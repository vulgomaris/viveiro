// Viveiro: painel local para acompanhar agentes do Claude Code, rotinas, aprovações e consumo.
// Só lê arquivos do computador (agentes, rotinas, skills, registros de sessão). Não gasta tokens.
// Rodar: node server.mjs   (porta 4321; só aceita conexões do próprio computador)
// Tudo que é pessoal fica em app/config.json (copie de config.exemplo.json). Guia: CLAUDE.md na raiz.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import webpush from 'web-push';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const APP = path.dirname(fileURLToPath(import.meta.url));
const CFG = (() => { for (const f of ['config.json', 'config.exemplo.json']) { try { return JSON.parse(fs.readFileSync(path.join(APP, f), 'utf8')); } catch {} } return {}; })();
const caminho = p => p.startsWith('~/') ? path.join(HOME, p.slice(2)) : path.resolve(APP, p); // ~/... ou relativo a app/
const RAIZ = caminho(CFG.raiz || '../exemplo'); // pasta onde moram os projetos, agentes, logs etc.
const naRaiz = p => (p.startsWith('~/') || path.isAbsolute(p)) ? caminho(p) : path.join(RAIZ, p);
const DONO = CFG.dono || 'Você';
const ORG = CFG.organizacao || 'Minha Empresa';
const PREFIXO = CFG.prefixoRotinas || 'com.viveiro.'; // rotinas do launchd: ~/Library/LaunchAgents/<prefixo><id>.plist
const COORD = CFG.coordenador || null; // id do agente coordenador (reuniões, resumos, análise de falhas)
const PUBLIC = path.join(APP, 'public');
const PORT = Number(process.env.PORT || CFG.porta || 4321);
const HOST = process.env.HOST || '127.0.0.1';

const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const ls = d => { try { return fs.readdirSync(d); } catch { return []; } };
const front = txt => {
  const m = txt.match(/^---\n([\s\S]*?)\n---/); const o = {}; let last = null;
  if (!m) return o;
  for (const line of m[1].split('\n')) {
    const it = line.match(/^\s+-\s+(.+)$/); // lista em várias linhas (skills:\n  - x)
    if (it && last && (o[last] === '' || Array.isArray(o[last]))) { if (o[last] === '') o[last] = []; o[last].push(it[1].trim().replace(/^["']|["']$/g, '')); continue; }
    const k = line.match(/^([\w-]+):\s*(.*)$/); if (!k) continue;
    last = k[1];
    let v = k[2].trim().replace(/^["']|["']$/g, '');
    if (v.startsWith('[')) v = v.slice(1, -1).split(',').map(x => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    o[k[1]] = v;
  }
  return o;
};

// ---------- Agentes (arquivos .agent.md) ----------
function agents() { // arquivos .agent.md (ou .md com frontmatter) nas pastas de config.pastasAgentes
  const out = [];
  for (const d of [].concat(CFG.pastasAgentes || ['agentes'])) {
    const dir = naRaiz(d);
    for (const f of ls(dir).filter(f => f.endsWith('.md'))) {
      const fm = front(read(path.join(dir, f)));
      if (!fm.name) continue;
      const slug = f.replace(/(\.agent)?\.md$/, '');
      out.push({ id: fm.id || norm(slug.split('-')[0]), file: path.join(dir, f), cwd: fm.pasta ? naRaiz(fm.pasta) : RAIZ, n: fm.name, f: fm.title || (fm.description || '').slice(0, 80), icon: fm.icon || '', tier: fm.model_tier || '', skills: Array.isArray(fm.skills) ? fm.skills : [] });
    }
  }
  return out;
}
let _ids = [], _idsT = 0;
const agIds = () => { if (Date.now() - _idsT > 10000) { _ids = agents().map(a => a.id); _idsT = Date.now(); } return _ids; };

// ---------- Rotinas (launchd) ----------
const DIAS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
function routines() {
  const dir = path.join(HOME, 'Library', 'LaunchAgents');
  let loaded = '';
  try { loaded = execFileSync('launchctl', ['list'], { encoding: 'utf8' }); } catch {}
  return ls(dir).filter(f => f.startsWith(PREFIXO) && !f.startsWith(PREFIXO + 'lembrete-') && f.endsWith('.plist')).map(f => {
    let j = {};
    try { j = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(dir, f)], { encoding: 'utf8' })); } catch {}
    const label = j.Label || f.replace('.plist', '');
    let cal = j.StartCalendarInterval || []; if (!Array.isArray(cal)) cal = [cal];
    const line = loaded.split('\n').find(l => l.trim().endsWith('\t' + label));
    const exit = line ? Number(line.split('\t')[1]) : null;
    return {
      id: label.replace(PREFIXO, ''), label, ligada: !!line, ultimoCodigo: exit,
      horarios: cal.map(c => ({ dia: c.Weekday, diaMes: c.Day, h: c.Hour ?? 0, m: c.Minute ?? 0 })),
      script: (j.ProgramArguments || []).join(' '),
    };
  });
}
function nextRunDate(r, now = new Date()) {
  let best = null;
  for (let add = 0; add < 62; add++) { // até 2 meses (rotinas mensais, chave Day)
    const d = new Date(now); d.setDate(d.getDate() + add);
    for (const h of r.horarios) {
      if (h.dia !== undefined && h.dia % 7 !== d.getDay()) continue;
      if (h.diaMes !== undefined && h.diaMes !== d.getDate()) continue;
      const t = new Date(d); t.setHours(h.h, h.m, 0, 0);
      if (t > now && (!best || t < best)) best = t;
    }
    if (best) break;
  }
  return best;
}
function nextRun(r, now = new Date()) {
  const best = Array.isArray(r) ? r.map(x => nextRunDate(x, now)).filter(Boolean).sort((a, b) => a - b)[0] : nextRunDate(r, now);
  if (!best) return null;
  const hh = best.getHours() + 'h' + (best.getMinutes() ? String(best.getMinutes()).padStart(2, '0') : '');
  const hoje = best.toDateString() === now.toDateString();
  const amanha = new Date(now.getTime() + 864e5).toDateString() === best.toDateString();
  const longe = best - now > 7 * 864e5;
  return (hoje ? 'hoje' : amanha ? 'amanhã' : longe ? best.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) : DIAS[best.getDay()]) + ' às ' + hh;
}
// rotina -> agente: config.rotinas ({"id-da-rotina": "id-do-agente"}); senão, a rotina com o mesmo id do agente (ou "<agente>-algo")
const rotAg = id => (CFG.rotinas || {})[id] || agIds().find(a => id === a || id.startsWith(a + '-')) || null;
const ROT_AG = new Proxy({}, { get: (_, id) => rotAg(String(id)) });

// ---------- Registros das rodadas (logs dos scripts) ----------
const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
// registro AAAA-MM-DD-<rotina>.log -> agente da rotina
const LOG_AG = f => { const m = path.basename(f).match(/^\d{4}-\d\d-\d\d-(.+)\.log$/); return m ? ROT_AG[m[1]] : null; };
// rotina (launchd) que gerou o log: pelo nome do arquivo (AAAA-MM-DD-<rotina>.log); senão, a rotina principal do agente
function rotinaDoLog(f, ag, rts) {
  const suf = f.replace(/^\d{4}-\d\d-\d\d-?/, '').replace(/\.log$/, '');
  const alias = CFG.apelidosLogs || {};
  const id = rts.find(r => r.id === (alias[suf] || suf) && ROT_AG[r.id] === ag) ? (alias[suf] || suf) : (rts.find(r => r.id === ag) || rts.find(r => ROT_AG[r.id] === ag && !/-dia$/.test(r.id)) || {}).id;
  return id || null;
}
// endereço /arquivo/ de um arquivo dentro da RAIZ (fora dela não abre)
const arquivoUrl = f => { const raiz = RAIZ + path.sep; return f.startsWith(raiz) ? '/arquivo/' + f.slice(raiz.length).split(path.sep).map(encodeURIComponent).join('/') : null; };
function runLogs(now = new Date()) {
  const out = [];
  const dirs = [].concat(CFG.pastasLogs || ['logs']).map(naRaiz);
  const rts = routines();
  for (const dir of dirs) {
    for (const f of ls(dir).filter(f => f.startsWith(ymd(now)) && f.endsWith('.log'))) {
      const full = path.join(dir, f); const ag = LOG_AG(full); if (!ag) continue;
      const parts = read(full).split(/^== início /m).slice(1);
      for (const p of parts) {
        const fim = p.match(/^== fim .*\(código (\d+)\)/m);
        const res = [...p.matchAll(/RESULTADO:\s*(ok|falhou)(?::\s*(.+))?/gi)].pop();
        let st = 'ok', motivo = '';
        if (!fim) st = (now - fs.statSync(full).mtimeMs < 90 * 60000) ? 'rodando' : 'falhou', motivo = st === 'falhou' ? 'A rodada parou no meio' : '';
        else if (res && res[1].toLowerCase() === 'falhou') st = 'falhou', motivo = (res[2] || '').trim();
        else if (fim[1] !== '0') st = 'falhou', motivo = 'O programa terminou com erro (código ' + fim[1] + ')';
        else if (/hit your (5-hour|weekly|usage) limit|usage limit reached|limit reached.{0,40}resets/i.test(p)) st = 'falhou', motivo = 'O limite do Claude acabou no meio da rodada' + ((p.match(/resets ([^\n(]+)/) || [])[1] ? ' (volta ' + p.match(/resets ([^\n(]+)/)[1].trim() + ')' : '');
        else if (!res && /marquei como falha|registrad[ao] como falhou|parei e marquei/i.test(p)) st = 'falhou', motivo = (p.split('\n').find(l => /falha|login|erro/i.test(l)) || '').replace(/[*_`]/g, '').slice(0, 160);
        const inicio = p.split('\n')[0].trim();
        const resumo = p.split('\n').slice(1).filter(l => !/^== fim|^RESULTADO:/.test(l)).join('\n').replace(/[*`]/g, '').trim(); const resumoCurto = resumo.length > 900 ? resumo.slice(-900).replace(/^[^\n]*\n/, '') : resumo; // começa numa linha inteira
        out.push({ agente: ag, rotina: rotinaDoLog(f, ag, rts), arquivo: arquivoUrl(full), inicio, resumo: resumoCurto, t: Date.parse(inicio.replace(/ ([+-]\d\d) (\d{4})$/, ' $2 GMT$100')) || 0, st, motivo });
      }
    }
  }
  return out.sort((x, y) => x.t - y.t);
}

// ---------- Notícias do dia (o JSON mais novo da pasta) ----------
function news() {
  const dir = naRaiz(CFG.pastaNoticias || 'noticias');
  const f = ls(dir).filter(f => f.endsWith('.json')).sort().pop();
  if (!f) return null;
  try { return JSON.parse(read(path.join(dir, f))); } catch { return null; }
}

// ---------- Sessões do Claude Code (tokens, tempo, rodadas) ----------
// "Você é o/a <Nome>" no começo da sessão = rodada daquele agente; sem isso = conversa sua
const AG_NAMES = new Proxy({}, { get: (_, k) => { const a = agents().find(a => norm(a.n.split(' ')[0]) === k || a.id === k); return a ? a.id : undefined; } });
const modelName = m => /opus/i.test(m) ? 'Opus' : /haiku/i.test(m) ? 'Haiku' : /sonnet/i.test(m) ? 'Sonnet' : /fable/i.test(m) ? 'Fable' : null;
const cache = new Map(); // arquivo -> {mtime, info}
function sessionInfo(file) {
  const st = fs.statSync(file);
  const c = cache.get(file);
  if (c && c.mtime === st.mtimeMs) return c.info;
  const info = { agent: null, first: null, last: null, tok: 0, models: {}, project: path.basename(path.dirname(file)), mtime: st.mtimeMs, arquivos: [], acao: '', dia: {} };
  for (const line of read(file).split('\n')) {
    if (!line) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.timestamp) { if (!info.first) info.first = d.timestamp; info.last = d.timestamp; }
    if (!info.agent) {
      const txt = typeof d.content === 'string' ? d.content : (d.type === 'user' && typeof d.message?.content === 'string' ? d.message.content : '');
      const m = txt && norm(txt.slice(0, 300)).match(/voce e (?:o|a) ([a-z]+(?: chefe)?)/);
      if (m) info.agent = AG_NAMES[m[1]] || AG_NAMES[m[1].split(' ')[0]] || null;
      if (txt && !info.agent) info.agent = 'eu';
    }
    if (d.type === 'assistant' && Array.isArray(d.message?.content)) for (const c of d.message.content) if (c.type === 'tool_use' && c.input) {
      const fp = c.input.file_path || c.input.path || c.input.notebook_path; if (typeof fp === 'string') { info.arquivos.push(fp); if (info.arquivos.length > 12) info.arquivos.shift(); }
      if (typeof c.input.description === 'string') info.acao = c.input.description.slice(0, 120);
    }
    const u = d.message?.usage;
    if (u && d.type === 'assistant') {
      const t = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
      info.tok += t;
      if (d.timestamp) { const k = ymd(new Date(d.timestamp)); info.dia[k] = (info.dia[k] || 0) + t; }
      const mn = modelName(d.message.model || ''); if (mn) info.models[mn] = (info.models[mn] || 0) + t;
    }
  }
  cache.set(file, { mtime: st.mtimeMs, info });
  return info;
}
function sessions(sinceMs) {
  const root = path.join(HOME, '.claude', 'projects');
  const out = [];
  for (const p of ls(root)) {
    const dir = path.join(root, p);
    for (const f of ls(dir).filter(f => f.endsWith('.jsonl'))) {
      const file = path.join(dir, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < sinceMs) continue;
      out.push(sessionInfo(file));
    }
  }
  return out;
}

// ---------- Skills ----------
function skills() {
  const out = [];
  const add = (dir, w, motivo) => { for (const s of ls(dir)) { if (s.startsWith('_') || s.startsWith('.')) continue; const fm = front(read(path.join(dir, s, 'SKILL.md'))); out.push({ id: s, w, d: (fm.description || '').slice(0, 220), ...(motivo ? { motivo } : {}) }); } };
  add(path.join(RAIZ, '.claude', 'skills'), 'cc');
  add(path.join(HOME, '.claude', 'skills'), 'user');
  for (const d of CFG.pastasSkills || []) add(naRaiz(d), 'os');
  // plugins instalados (impeccable, last30days, caveman...)
  const pc = path.join(HOME, '.claude', 'plugins', 'cache');
  for (const mk of ls(pc)) for (const pl of ls(path.join(pc, mk))) {
    const vers = ls(path.join(pc, mk, pl)).sort(); const v = vers[vers.length - 1]; if (!v) continue;
    const sd = path.join(pc, mk, pl, v, 'skills');
    for (const s of ls(sd)) { const fm = front(read(path.join(sd, s, 'SKILL.md'))); if (fm.name || fm.description) out.push({ id: s, w: 'plugin', plugin: pl, d: (fm.description || '').slice(0, 220) }); }
  }
  const seen = new Set();
  return out.filter(s => !seen.has(s.id) && seen.add(s.id));
}

// rótulo de cada pasta de conversa do Claude Code (~/.claude/projects/<pasta>): config.rotulosPastas [["regex", "Rótulo"], ...]
const PASTAS = (CFG.rotulosPastas || []).map(([r, l]) => [new RegExp(r), l]);
// sala do escritório onde a conversa está mexendo (pelos últimos arquivos editados; senão, pela pasta da conversa)
const salaDe = s => {
  const txt = (s.arquivos.slice(-6).join(' ') || '') + ' ' + s.project;
  for (const [sala, r] of Object.entries(CFG.salas || {})) if (new RegExp(r, 'i').test(txt)) return sala; // config.salas {"id-da-sala": "regex"}
  return 'gest';
};
const projLabel = d => { const m = PASTAS.find(([r]) => r.test(d)); if (m) return m[1]; const x = d.replace(/^-Users-[^-]+/, '').replace(/^-/, '').replace(/-/g, ' ').trim(); return x || 'Pasta pessoal'; };
// ---------- Montagem ----------
function live() {
  const now = new Date();
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const week = now.getTime() - 7 * 864e5;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const ss = sessions(Math.min(start.getTime(), week, monthStart.getTime()));
  const mk = ymd(monthStart); // conta só os tokens gastos a partir do dia 1 (conversa que começou no mês passado não entra inteira)
  const month = ss.filter(s => s.last && new Date(s.last) >= monthStart).map(s => ({ ...s, tok: Object.entries(s.dia || {}).reduce((t, [k, v]) => k >= mk ? t + v : t, 0) }));
  const stats = list => {
    const tok = list.reduce((t, s) => t + s.tok, 0);
    const models = {}; list.forEach(s => Object.entries(s.models).forEach(([m, v]) => models[m] = (models[m] || 0) + v));
    const tot = Object.values(models).reduce((x, y) => x + y, 0);
    const pct = Object.fromEntries(Object.entries(models).filter(([m]) => m !== 'Fable').map(([m, v]) => [m, Math.round(v / tot * 100)]));
    const projs = {}; list.forEach(s => { const k = projLabel(s.project); projs[k] = (projs[k] || 0) + s.tok; });
    return { tok: Math.round(tok / 1000), runs: list.length, min: Math.round(list.reduce((t, s) => t + (new Date(s.last) - new Date(s.first)), 0) / 60000), models: tot ? pct : {}, pastas: Object.fromEntries(Object.entries(projs).map(([k, v]) => [k, Math.round(v / Math.max(tok, 1) * 100)])) };
  };
  const today = ss.filter(s => s.last && new Date(s.last) >= start);
  const rts = routines();
  const logs = runLogs(now);
  const ags = agents().map(a => {
    const mes = stats(month.filter(s => s.agent === a.id));
    const mine = today.filter(s => s.agent === a.id);
    const tok = mine.reduce((t, s) => t + s.tok, 0);
    const min = Math.round(mine.reduce((t, s) => t + (new Date(s.last) - new Date(s.first)), 0) / 60000);
    const models = {}; mine.forEach(s => Object.entries(s.models).forEach(([m, v]) => models[m] = (models[m] || 0) + v));
    const tot = Object.values(models).reduce((x, y) => x + y, 0);
    const pct = Object.fromEntries(Object.entries(models).filter(([m]) => m !== 'Fable').map(([m, v]) => [m, Math.round(v / tot * 100)]));
    const running = mine.some(s => now - s.mtime < 3 * 60000) || logs.some(l => l.agente === a.id && l.st === 'rodando');
    const minhas = rts.filter(r => ROT_AG[r.id] === a.id); const r = minhas.find(r => r.ligada) || minhas[0];
    const myLogs = logs.filter(l => l.agente === a.id); const lastLog = myLogs[myLogs.length - 1];
    const lastS = mine.sort((x, y) => new Date(y.last) - new Date(x.last))[0];
    // última rodada de hoje (pelo registro do script ou, sem ele, pela sessão do Claude Code)
    const key = lastLog ? lastLog.inicio : lastS ? lastS.first : null;
    const visto = key && (VISTOS()[a.id] === key || jread('falhas-resolvidas.json', []).includes(a.id + '|' + key));
    const failed = !visto && ((lastLog && lastLog.st === 'falhou') || (r && r.ultimoCodigo && r.ultimoCodigo !== 0));
    // na sala só enquanto trabalha ou até você dar OK/Dispensar; senão, área comum
    const s = running ? 'trabalhando' : failed ? 'falhou' : key && !visto ? 'concluido' : 'livre';
    const hhmm = t => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const task = running ? (lastS ? `Rodada em andamento (começou ${hhmm(lastS.first)})` : 'Rodada em andamento') : failed ? 'A última rodada falhou' + (lastLog && lastLog.motivo ? ': ' + lastLog.motivo : '') : lastS ? `Última rodada hoje às ${hhmm(lastS.first)}` : 'Sem rodada hoje';
    const ultima = key ? { key, quando: lastLog ? (lastLog.inicio.match(/\d\d:\d\d/) || [''])[0] : hhmm(lastS.first), st: lastLog ? lastLog.st : 'ok', motivo: lastLog?.motivo || '', resumo: lastLog?.resumo || '', rotina: lastLog?.rotina || null, arquivo: lastLog?.arquivo || null, inicio: lastLog?.inicio || null, codigo: r && r.ultimoCodigo || 0 } : null;
    return { ...a, ultima, mes, s, task, tok: Math.round(tok / 1000), min, runs: mine.length, models: tot ? pct : null, model: tot ? Object.entries(pct).sort((x, y) => y[1] - x[1])[0]?.[0] : null, next: r ? (r.ligada ? 'Próxima rodada: ' + (nextRun(minhas.filter(x => x.ligada)) || '—') : 'Rotina desligada') : null,
      rotinas: minhas.map(x => x.id),
      hoje: myLogs.map(l => ({ quando: (l.inicio.match(/\d\d:\d\d/) || [''])[0], st: l.st, motivo: l.motivo, rotina: l.rotina, resumo: l.resumo.split('\n').filter(Boolean).slice(-1)[0] || '' })) };
  });
  const sum = arr => Math.round(arr.reduce((t, s) => t + s.tok, 0) / 1000);
  try { postarFalhas(logs.filter(l => l.st === 'falhou')); } catch (e) { console.error(e); }
  return {
    geradoEm: now.toISOString(),
    noticias: news(),
    agenda: (() => { try { return JSON.parse(read(naRaiz(CFG.agenda || 'agenda.json'))); } catch { return []; } })(), // [{dia:'AAAA-MM-DD', hora, titulo, onde}]
    avisos: jread('avisos.json', []).slice(0, 50),
    aprovacoes: jread('aprovacoes.json', []).filter(a => !['concluido', 'deletado'].includes(a.status) || now - new Date(a.atualizado) < 14 * 864e5),
    pushInscritos: jread('push.json', []).length,
    falhas: (r => Object.values(logs.reduce((o, l) => (o[l.agente] = l, o), {})).filter(l => l.st === 'falhou' && !r.includes(l.agente + '|' + l.inicio)))(jread('falhas-resolvidas.json', [])), // só a última rodada de cada agente
    pendencias: (() => { // todos os itens abertos do PENDENCIAS.md, com as tags de quem age; "ideia" = seção "Para depois"
      let secao = ''; const out = [];
      for (const l of read(naRaiz(CFG.pendencias || 'PENDENCIAS.md')).split('\n')) {
        const h = l.match(/^## (.+)/); if (h) { secao = h[1].replace(/\(.*?\)/g, '').trim(); continue; }
        if (!/^- /.test(l)) continue;
        const t = l.slice(2).replace(/[*`]/g, ''); const m = t.match(/^((?:#[^\s:,]+(?:\s*,\s*|\s+e\s+|\s+)?)+):\s*(.*)$/);
        const partes = (m ? m[2] : t).split(' | '); const campo = r => { const f = partes.slice(1).find(x => r.test(x)); return f ? f.replace(r, '').trim() : ''; }; // ideia: "texto | desde 20/11 | parou: motivo"
        if (/^- ~~/.test(l)) continue; // riscado pelo botão "feito": some do Viveiro, a próxima conversa apaga a linha
        const tags = m ? m[1].match(/#[^\s:,]+/g).map(x => x.slice(1)) : ['Geral'];
        const agendado = /^Próximas/i.test(secao) || tags.some(x => norm(x) === 'agendado');
        out.push({ tags: tags.filter(x => norm(x) !== 'agendado'), texto: partes[0], desde: campo(/^desde\s+/i), motivo: campo(/^par(ou|ado)\s*:?\s*/i), secao, ideia: /^Para depois/.test(secao) && !agendado,
          agendado, data: agendado ? dataDoTexto(partes[0], now) : null, linha: l });
      }
      return out; })(),
    reunioes: (() => { // relatórios de reunião do time (<pastaReunioes>/AAAA-MM-DD/relatorio.html), mais recente primeiro
      const dir = naRaiz(CFG.pastaReunioes || 'reunioes');
      const L = ls(dir).filter(d => /^\d{4}-\d\d-\d\d$/.test(d) && fs.existsSync(path.join(dir, d, 'relatorio.html'))).sort().reverse().map(d => {
        const f = path.join(dir, d, 'relatorio.html');
        const titulo = ((read(f).match(/<title>([^<]*)<\/title>/i) || [])[1] || '').trim();
        return { data: d, titulo, url: arquivoUrl(f) };
      });
      try { postarReunioes(L); } catch (e) { console.error(e); }
      try { postarResumos(); } catch (e) { console.error(e); }
      return L; })(),
    lembretes: lembretes(now), // lembretes de uma vez do launchd (<prefixo>lembrete-*), com a próxima data
    limite: (() => { try { return JSON.parse(read(path.join(path.dirname(PUBLIC), 'data', 'limite.json'))); } catch { return null; } })(),
    agentes: ags,
    rotinas: rts.map(r => ({ ...r, proxima: nextRun(r) })),
    skills: skills(),
    consumo: { desde: ymd(monthStart), mesMil: sum(month), conversasMesMil: sum(month.filter(s => s.agent === 'eu')),
      conversasAtivas: ss.filter(s => s.agent === 'eu' && now - s.mtime < 3 * 60000).map(s => ({ pasta: projLabel(s.project), sala: salaDe(s), acao: s.acao, desde: s.first })),
      conversasPorPastaMes: Object.entries(month.filter(s => s.agent === 'eu').reduce((o, s) => { const k = projLabel(s.project); o[k] = (o[k] || 0) + s.tok; return o; }, {})).map(([pasta, t]) => ({ pasta, mil: Math.round(t / 1000) })).sort((a, b) => b.mil - a.mil),
      hojeMil: sum(today), semanaMil: sum(ss.filter(s => s.last && new Date(s.last).getTime() >= week)), conversasEuHojeMil: sum(today.filter(s => s.agent === 'eu')),
      conversasPorPasta: Object.entries(today.filter(s => s.agent === 'eu').reduce((o, s) => { const k = projLabel(s.project); o[k] = (o[k] || 0) + s.tok; return o; }, {}))
        .map(([pasta, t]) => ({ pasta, mil: Math.round(t / 1000) })).sort((a, b) => b.mil - a.mil) },
  };
}

// ---------- Push no celular ----------
const DATA = path.join(path.dirname(PUBLIC), 'data');
const jread = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { return d; } };
const jwrite = (f, v) => { fs.mkdirSync(DATA, { recursive: true }); const t = path.join(DATA, f + '.tmp'); fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, path.join(DATA, f)); };
let VAPID = jread('vapid.json', null);
if (!VAPID) { VAPID = webpush.generateVAPIDKeys(); jwrite('vapid.json', VAPID); } // chaves dos avisos no celular, criadas na 1ª vez
webpush.setVapidDetails('mailto:' + (CFG.emailAvisos || 'viveiro@example.com'), VAPID.publicKey, VAPID.privateKey);
async function avisar({ agente, titulo, texto, link }) {
  const ag = agents().find(a => a.id === agente);
  const quem = ag ? ((ag.icon ? ag.icon + ' ' : '') + ag.n.split(' ')[0]) : (agente || 'Viveiro');
  const aviso = { semCanal: arguments[0].semCanal, id: Date.now(), agente: agente || null, quem, titulo: titulo || '', texto: texto || '', link: link || '/', em: new Date().toISOString() };
  // resumo do dia do coordenador: vai para #reunioes com o botão "Abrir o resumo", e o push abre o resumo
  const dRes = COORD && agente === COORD && /resumo do dia/i.test(titulo || '') ? ls(RESUMO_DIR).filter(f => /^\d{4}-\d\d-\d\d\.md$/.test(f)).sort().pop()?.slice(0, 10) : null;
  if (dRes) { aviso.link = resumoUrl(dRes); aviso.semCanal = true; if (!postarResumo(dRes, texto)) postar('reunioes', COORD, `Resumo do dia: ${texto || ''}`, { tipo: 'info', link: aviso.link, linkTxt: 'Abrir o resumo' }); }
  const hist = jread('avisos.json', []); hist.unshift(aviso); jwrite('avisos.json', hist.slice(0, 300));
  if (!aviso.semCanal) postar(/falh/i.test(aviso.titulo) ? 'falhas' : canalDo(agente, titulo + ' ' + texto), agente || 'viveiro', (titulo ? titulo + ': ' : '') + (texto || ''));
  const subs = jread('push.json', []); const vivos = [];
  for (const sub of subs) {
    try { await webpush.sendNotification(sub, JSON.stringify({ title: quem + (titulo ? ': ' + titulo : ''), body: texto, url: aviso.link, tag: 'viveiro-' + aviso.id })); vivos.push(sub); }
    catch (e) { if (![404, 410].includes(e.statusCode)) vivos.push(sub); console.error('push', e.statusCode || e.message); }
  }
  jwrite('push.json', vivos);
  return { ok: true, enviados: vivos.length };
}
const body = req => new Promise(res => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); });
// Próximos / Agendado: primeira data dd/mm(/aaaa) do texto. Sem ano: este ano, ou o próximo se já passou há mais de 2 meses.
function dataDoTexto(t, now) {
  const m = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/); if (!m) return null;
  let y = m[3] ? Number(m[3]) : now.getFullYear(); const d = new Date(y, Number(m[2]) - 1, Number(m[1]));
  if (!m[3] && now - d > 60 * 864e5) d.setFullYear(y + 1);
  return ymd(d);
}
const LEMBRETES_CACHE = {};
function lembretes(now) { // lê ~/Library/LaunchAgents/<prefixo>lembrete-*.plist; mostra só os que ainda vão tocar
  const dir = path.join(HOME, 'Library', 'LaunchAgents'); const out = [];
  let fs_; try { fs_ = fs.readdirSync(dir).filter(f => f.startsWith(PREFIXO + 'lembrete-') && f.endsWith('.plist')); } catch { return out; }
  for (const f of fs_) {
    const p = path.join(dir, f); let st; try { st = fs.statSync(p); } catch { continue; }
    let c = LEMBRETES_CACHE[f]; if (!c || c.mtime !== st.mtimeMs) {
      try { c = { mtime: st.mtimeMs, j: JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', p], { encoding: 'utf8' })) }; } catch { continue; }
      LEMBRETES_CACHE[f] = c;
    }
    const j = c.j; const cal = [].concat(j.StartCalendarInterval || []);
    const datas = cal.filter(x => x.Month && x.Day).map(x => { const d = new Date(now.getFullYear(), x.Month - 1, x.Day, x.Hour || 0, x.Minute || 0); if (d < now) d.setFullYear(d.getFullYear() + 1); return d; })
      .filter(d => d - now < 300 * 864e5).sort((a, b) => a - b); // data já passada vira "ano que vem": esconde (lembrete de uma vez que já tocou)
    if (!datas.length) continue;
    const arg = (j.ProgramArguments || []).join(' '); const jf = (arg.match(/([\w.-]+\.json)/) || [])[1];
    let titulo = j.Label.replace(PREFIXO + 'lembrete-', 'Lembrete ');
    if (jf) { try { titulo = JSON.parse(read(naRaiz(path.join(CFG.pastaLembretes || 'lembretes', jf)))).titulo || titulo; } catch {} }
    const d = datas[0];
    out.push({ label: j.Label, titulo, data: ymd(d), hora: String(d.getHours()).padStart(2, '0') + 'h' + (d.getMinutes() ? String(d.getMinutes()).padStart(2, '0') : '') });
  }
  return out;
}
// pedido vindo do próprio computador (não de um proxy como o Tailscale Serve)
const local = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'];

// ---------- Aprovações (quadro próprio do Viveiro) ----------
// Status: aguardando · revisao (ajustar) · aprovado · agendado · concluido (postado) · pausado · deletado (rejeitado)
const AP_ST = ['aguardando', 'revisao', 'aprovado', 'agendado', 'concluido', 'pausado', 'deletado'];
const AP_CAMPOS = ['item', 'projeto', 'rede', 'tipo', 'data', 'origem', 'texto', 'observacao', 'ajuste', 'link', 'arquivo', 'agente', 'status',
  'decidir', 'hora', 'conta', 'contexto', 'custo', // campos novos de 04/12 (docs/cartoes-aprovacao-proposta.md), todos opcionais
  'previa', 'roteiro', 'texto_arte', 'fontes']; // estes quatro podem ser lista ou objeto
const AP_JSON = ['previa', 'roteiro', 'texto_arte', 'fontes'];
const limpa = (o, campos) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => campos.includes(k) && (typeof v === 'string' || v === null || (AP_JSON.includes(k) && typeof v === 'object' && JSON.stringify(v).length < 30000))).map(([k, v]) => [k, v === null ? null : typeof v === 'string' ? v.slice(0, 12000) : v]));
function apCriar(dados, quem) {
  const ap = jread('aprovacoes.json', []);
  const novos = (Array.isArray(dados) ? dados : [dados]).map(d => {
    const c = limpa(d, AP_CAMPOS);
    if (!c.item) throw new Error('falta o campo "item"');
    if (c.link && ap.some(a => a.link === c.link && a.status !== 'deletado')) return null; // não repete
    const agora = new Date().toISOString();
    return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ...c, status: AP_ST.includes(c.status) ? c.status : 'aguardando', criado: agora, atualizado: agora, historico: [{ em: agora, quem, status: c.status || 'aguardando' }] };
  }).filter(Boolean);
  jwrite('aprovacoes.json', novos.concat(ap));
  novos.filter(n => n.status === 'aguardando').forEach(n => postar('aprovacoes', n.agente || 'viveiro', 'Pedido novo: ' + n.item, { apr: n.id, tipo: 'acao' }));
  return { ok: true, criados: novos.map(n => n.id), repetidos: (Array.isArray(dados) ? dados.length : 1) - novos.length };
}
function apMudar(id, dados, quem) {
  const ap = jread('aprovacoes.json', []); const a = ap.find(x => x.id === id);
  if (!a) throw new Error('cartão não encontrado');
  const c = limpa(dados, AP_CAMPOS);
  if (c.status && !AP_ST.includes(c.status)) throw new Error('status inválido');
  Object.assign(a, c, { atualizado: new Date().toISOString() });
  if (c.status) a.historico = (a.historico || []).concat([{ em: a.atualizado, quem: quem || a.agente || 'agente', status: c.status }]);
  jwrite('aprovacoes.json', ap);
  return { ok: true, cartao: a };
}
const json = (res, code, v) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(v)); };

const VISTOS = () => jread('vistos.json', {});

// ---------- Conversa (chat do Viveiro) ----------
// canal de cada agente: config.canais {"id-do-agente": "canal"}; sem isso, #geral
const canalDo = (ag) => (CFG.canais || {})[ag] || 'geral';
const tipoDe = t => /falh|erro|não consegui|nao consegui/i.test(t) ? 'falha' : /aprova|esperando você|precisa do seu|pedido novo/i.test(t) ? 'acao' : /publiquei|agendei|no ar|conclu|pronto|feito|respondi|criad|enviad/i.test(t) ? 'ok' : 'info';
const DIGITANDO = {}; // canal -> agente
function postar(canal, a, t, extra = {}) {
  const c = jread('conversa.json', {}); const m = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), a, t: String(t).slice(0, 4000), em: new Date().toISOString(), tipo: a === 'eu' ? 'eu' : tipoDe(String(t)), ...extra };
  (c[canal] = c[canal] || []).push(m); c[canal] = c[canal].slice(-300); jwrite('conversa.json', c); return m;
}
// cada relatório novo de reunião vira uma mensagem do coordenador em #reunioes (uma vez cada)
function postarReunioes(lista) {
  const ja = jread('reunioes-postadas.json', []); let mudou = false;
  for (const r of [...lista].reverse()) { if (ja.includes(r.data)) continue; ja.push(r.data); mudou = true;
    const [y, m, d] = r.data.split('-'); postar('reunioes', COORD || 'viveiro', `Relatório da reunião do time de ${d}/${m}/${y} pronto${r.titulo ? ': ' + r.titulo : ''}. Abra pelo botão abaixo; se quiser mudar algo, responda aqui.`, { tipo: 'acao', link: r.url, linkTxt: 'Abrir o relatório' }); }
  if (mudou) jwrite('reunioes-postadas.json', ja.slice(-200));
}
// resumo do dia do coordenador (<pastaResumos>/AAAA-MM-DD.md) também cai em #reunioes, com botão que abre o resumo como página
const RESUMO_DIR = naRaiz(CFG.pastaResumos || 'resumos');
const resumoUrl = d => arquivoUrl(path.join(RESUMO_DIR, d + '.md')) + '?ver=pagina';
function postarResumo(d, texto) {
  const ja = jread('resumos-postados.json', null) ?? ls(RESUMO_DIR).filter(f => /^\d{4}-\d\d-\d\d\.md$/.test(f)).map(f => f.slice(0, 10)); // 1ª vez: os que já existem contam como já postados
  if (ja.includes(d)) return false;
  const [y, m, dd] = d.split('-');
  postar('reunioes', COORD || 'viveiro', texto ? `Resumo do dia ${dd}/${m}: ${texto}` : `Resumo do dia ${dd}/${m}/${y} pronto. Abra pelo botão abaixo; se quiser mudar algo, responda aqui.`, { tipo: 'info', link: resumoUrl(d), linkTxt: 'Abrir o resumo' });
  ja.push(d); jwrite('resumos-postados.json', ja.slice(-200)); return true;
}
// rede de segurança: se o push do resumo não saiu, o resumo aparece sozinho 15 min depois de gravado
function postarResumos() {
  for (const f of ls(RESUMO_DIR).filter(f => /^\d{4}-\d\d-\d\d\.md$/.test(f)).sort()) {
    let st; try { st = fs.statSync(path.join(RESUMO_DIR, f)); } catch { continue; }
    if (Date.now() - st.mtimeMs > 15 * 60000) postarResumo(f.slice(0, 10));
  }
}
// markdown simples -> página (títulos, listas, negrito, itálico, código, links)
function mdPagina(md, titulo) {
  const e = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inl = s => e(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  let h = '', lista = false;
  for (const l of md.split('\n')) {
    const li = l.match(/^\s*[-*]\s+(.*)$/), hd = l.match(/^(#{1,4})\s+(.*)$/);
    if (!li && lista) { h += '</ul>'; lista = false; }
    if (li) { if (!lista) { h += '<ul>'; lista = true; } h += `<li>${inl(li[1])}</li>`; }
    else if (hd) h += `<h${hd[1].length}>${inl(hd[2])}</h${hd[1].length}>`;
    else if (l.trim()) h += `<p>${inl(l)}</p>`;
  }
  if (lista) h += '</ul>';
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(titulo)}</title><style>body{background:#fffdf6;color:#222;font:17px/1.55 -apple-system,system-ui,sans-serif;max-width:720px;margin:0 auto;padding:28px 20px 60px;overflow-wrap:anywhere}h1{color:#1f6b34;font-size:1.6em;margin:.2em 0 .8em}h2,h3,h4{color:#1f6b34;margin:1.4em 0 .4em}p strong:only-child{color:#1f6b34}ul{padding-left:1.2em}li{margin:.35em 0}code{background:#eef3ea;padding:1px 5px;border-radius:4px;font-size:.88em;word-break:break-all}a{color:#1f6b34}</style></head><body>${h}</body></html>`;
}
// falhas das rodadas também caem em #falhas (uma vez cada)
function postarFalhas(falhas) {
  const ja = jread('falhas-postadas.json', []); let mudou = false;
  for (const f of falhas) { const k = f.agente + '|' + f.inicio; if (ja.includes(k)) continue; ja.push(k); mudou = true; postar('falhas', f.agente, 'A rodada falhou' + (f.motivo ? ': ' + f.motivo : '.'), { tipo: 'falha', falha: { agente: f.agente, inicio: f.inicio } }); }
  if (mudou) jwrite('falhas-postadas.json', ja.slice(-500));
}
const CLAUDE_BIN = CFG.claude ? caminho(CFG.claude) : path.join(HOME, '.local', 'bin', 'claude');
function responder(canal, agId) {
  const ag = agents().find(a => a.id === agId); if (!ag || DIGITANDO[canal]) return;
  DIGITANDO[canal] = agId;
  const hist = (jread('conversa.json', {})[canal] || []).slice(-20).map(m => `[${new Date(m.em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}] ${m.a === 'eu' ? DONO : m.a}: ${m.t}`).join('\n');
  const prompt = `Você é ${ag.n}${ag.f ? ' (' + ag.f + ')' : ''}, agente de ${ORG}. ${DONO} está falando com você pelo chat do Viveiro (canal ${canal.startsWith('dm-') ? 'conversa direta' : '#' + canal}).
Antes de responder, leia a sua ficha: ${ag.file}. As regras dela valem acima de tudo (nada sai em nome de ${DONO} sem o "sim" dela ou dele).
Histórico recente da conversa:
${hist}

Responda à última mensagem de ${DONO} em português do Brasil, como numa conversa: curto (até uns 600 caracteres), direto, sem markdown pesado.
Se for algo que dá para fazer agora com as ferramentas que você tem aqui (ler e editar seus arquivos, pesquisar na web), faça e conte o que fez.
Se precisar de navegador ou de publicar algo, não faça agora: diga que entra na sua próxima rodada e anote o pedido em pedidos.md (na pasta onde você roda) com data, seu nome e o pedido.
Sua resposta inteira vai direto para o chat; não escreva nada além dela.`;
  const tools = CFG.ferramentasChat || 'Read,Edit,Write,Glob,Grep,WebSearch,WebFetch';
  const p = spawn(CLAUDE_BIN, ['-p', prompt, '--model', CFG.modeloChat || 'sonnet', '--allowedTools', tools], { cwd: ag.cwd, env: { ...process.env, PATH: path.join(HOME, '.local', 'bin') + ':/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin' } });
  let out = '', err = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
  const timer = setTimeout(() => p.kill('SIGTERM'), 6 * 60000);
  p.on('close', code => {
    clearTimeout(timer); delete DIGITANDO[canal];
    const txt = out.trim() || ('Não consegui responder agora' + (err ? ' (' + err.trim().slice(0, 160) + ')' : '') + '.');
    postar(canal, agId, txt, { tipo: out.trim() ? 'info' : 'falha' });
    avisar({ agente: agId, titulo: 'respondeu', texto: txt.slice(0, 140), link: '/#conversa', semCanal: true }).catch(() => {});
    if (code) console.error('chat', agId, code, err.slice(0, 300));
  });
}
// quem responde: conversa direta = o próprio agente; canal = quem for chamado com @nome; #reunioes = o coordenador
function quemResponde(canal, texto) {
  if (canal.startsWith('dm-')) return canal.slice(3);
  const ags = agents(); const t = norm(texto);
  const m = ags.find(a => t.includes('@' + norm(a.n.split(' ')[0])) || t.includes('@' + a.id));
  if (m) return m.id;
  if (canal === 'reunioes' && COORD) return COORD;
  return null;
}

// ---------- Servidor ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (url.pathname === '/api/config') return json(res, 200, { dono: DONO, organizacao: ORG, raiz: RAIZ });
  if (url.pathname === '/favicon.ico') { try { const b = fs.readFileSync(path.join(PUBLIC, 'icon-192.png')); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' }); return res.end(b); } catch { res.writeHead(404); return res.end(); } }
  if (url.pathname === '/api/push/chave') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ chave: VAPID?.publicKey })); }
  if (url.pathname === '/api/push/inscrever' && req.method === 'POST') {
    body(req).then(sub => { if (!sub.endpoint) { res.writeHead(400); return res.end(); } const subs = jread('push.json', []).filter(s => s.endpoint !== sub.endpoint); subs.push(sub); jwrite('push.json', subs); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
    return;
  }
  if (url.pathname === '/api/limite' && req.method === 'POST') { // % semanal informado à mão (quando a barra de status não grava sozinha)
    if (!local(req)) { res.writeHead(403); return res.end(); }
    body(req).then(b => { const p = Number(b.pct); if (!(p >= 0 && p <= 100)) throw new Error('pct inválido'); fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(path.join(DATA, 'limite.json'), JSON.stringify({ rate_limits: { seven_day: { used_percentage: p, resets_at: null } }, salvoEm: new Date().toISOString(), manual: true })); return json(res, 200, { ok: true }); }).catch(e => { res.writeHead(400); res.end(String(e.message)); });
    return;
  }
  // Festa no escritório: para comemorar coisa boa. POST {motivo, minutos?, agente?} liga a discoteca em todos os aparelhos com o Viveiro aberto.
  // Chamado de dentro do Mac (agente/curl) também manda push; do botão 🪩 da página não. Histórico em data/festas.json.
  if (url.pathname === '/api/marcos') { try { return json(res, 200, JSON.parse(read(path.join(path.dirname(PUBLIC), 'dados', 'marcos.json'))).marcos || []); } catch { return json(res, 200, []); } }
  if (url.pathname === '/api/festa' && req.method === 'GET') {
    const h = jread('festas.json', []); const atual = h[0] && Date.parse(h[0].ate) > Date.now() ? h[0] : null;
    return json(res, 200, { atual, historico: h.slice(0, 50) });
  }
  if (url.pathname === '/api/festa' && req.method === 'POST') {
    body(req).then(async b => {
      const min = Math.max(1, Math.min(60, Number(b.minutos) || 10));
      const f = { id: Date.now(), motivo: String(b.motivo || 'Festa no escritório!').slice(0, 140), agente: b.agente || null, inicio: new Date().toISOString(), ate: new Date(Date.now() + min * 60000).toISOString() };
      const h = jread('festas.json', []); h.unshift(f); jwrite('festas.json', h.slice(0, 200));
      if (b.marco && b.projeto) { // a conquista também entra no calendário de marcos do projeto
        const mf = path.join(path.dirname(PUBLIC), 'dados', 'marcos.json'); let m; try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { m = { marcos: [] }; }
        const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
        if (!m.marcos.some(x => x.data === hoje && x.titulo === (b.titulo || f.motivo))) { m.marcos.push({ data: hoje, projeto: String(b.projeto), tipo: b.tipo || 'marco', titulo: String(b.titulo || f.motivo).slice(0, 140), texto: String(b.texto || '').slice(0, 400) }); fs.writeFileSync(mf, JSON.stringify(m, null, 1) + '\n'); }
      }
      if (local(req) && b.avisar !== false) await avisar({ agente: b.agente, titulo: '🪩 Festa no escritório', texto: f.motivo + ' Vem dançar com a gente!', link: '/#escritorio' }).catch(() => {});
      json(res, 200, f);
    }).catch(e => { res.writeHead(500); res.end(String(e.message)); });
    return;
  }
  if (url.pathname === '/api/festa/fim' && req.method === 'POST') {
    const h = jread('festas.json', []); if (h[0] && Date.parse(h[0].ate) > Date.now()) { h[0].ate = new Date().toISOString(); jwrite('festas.json', h); }
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/avisar' && req.method === 'POST') {
    if (!local(req)) { res.writeHead(403); return res.end(); }
    body(req).then(avisar).then(r => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r)); }).catch(e => { res.writeHead(500); res.end(String(e.message)); });
    return;
  }
  if (url.pathname === '/api/aprovacoes' && req.method === 'GET') {
    let ap = jread('aprovacoes.json', []);
    for (const k of ['status', 'agente', 'origem', 'projeto']) { const v = url.searchParams.get(k); if (v) ap = ap.filter(a => a[k] === v); }
    return json(res, 200, ap);
  }
  if (url.pathname === '/api/aprovacoes' && req.method === 'POST') {
    if (!local(req)) return json(res, 403, { erro: 'só agentes deste computador criam cartões' });
    body(req).then(d => json(res, 200, apCriar(d, d.agente || 'agente'))).catch(e => json(res, 400, { erro: e.message }));
    return;
  }
  const m = url.pathname.match(/^\/api\/aprovacoes\/([\w-]+)$/);
  if (m && req.method === 'PATCH') {
    if (!/application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { erro: 'use JSON' });
    // navegador (tela do Viveiro) = o dono; curl de dentro do computador = agente
    const daTela = !!(req.headers['sec-fetch-mode'] || req.headers.origin) || !local(req);
    body(req).then(d => { try { json(res, 200, apMudar(m[1], d, daTela ? DONO : (typeof d.quem === 'string' && d.quem !== DONO ? d.quem.slice(0, 40) : null))); } catch (e) { json(res, 400, { erro: e.message }); } });
    return;
  }
  if (url.pathname === '/api/arte') { // imagem ou vídeo listado no campo "arquivo" (ou "previa", com de=previa) de um cartão (só esses)
    const a = jread('aprovacoes.json', []).find(x => x.id === url.searchParams.get('id'));
    const campo = url.searchParams.get('de') === 'previa' ? a?.previa : a?.arquivo;
    const lista = (Array.isArray(campo) ? campo : String(campo || '').split(',')).map(x => String(x).trim()).filter(Boolean);
    const f = lista[Number(url.searchParams.get('n') || 0)];
    if (!f) { res.writeHead(404); return res.end(); }
    const abs = path.resolve(RAIZ, f.replace(/^~\//, HOME + '/'));
    const IMG = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };
    const tipo = IMG[path.extname(abs).toLowerCase()];
    if (!abs.startsWith(RAIZ + path.sep) || !tipo) { res.writeHead(403); return res.end(); }
    let st; try { st = fs.statSync(abs); } catch { res.writeHead(404); return res.end(); }
    const rg = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range); // vídeo no Safari/iPhone só toca com Range
    if (rg && st.size) { const i = rg[1] ? +rg[1] : 0, f2 = rg[2] ? Math.min(+rg[2], st.size - 1) : st.size - 1; res.writeHead(206, { 'Content-Type': tipo, 'Content-Range': `bytes ${i}-${f2}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': f2 - i + 1, 'Cache-Control': 'no-store' }); return fs.createReadStream(abs, { start: i, end: f2 }).pipe(res); }
    res.writeHead(200, { 'Content-Type': tipo, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }); return fs.createReadStream(abs).pipe(res);
  }
  if (url.pathname === '/api/financeiro') { try { return json(res, 200, JSON.parse(read(path.join(path.dirname(PUBLIC), 'dados', 'financeiro.json')))); } catch { return json(res, 200, { custos: [], anuncios: [] }); } }
  if (url.pathname === '/api/projetos') { try { return json(res, 200, JSON.parse(read(path.join(path.dirname(PUBLIC), 'dados', 'projetos.json')))); } catch { return json(res, 200, {}); } }
  if (url.pathname.startsWith('/arquivo/')) {
    // abre materiais dos projetos: só dentro da RAIZ, sem arquivos escondidos
    const rel = decodeURIComponent(url.pathname.slice('/arquivo/'.length));
    const f = path.resolve(RAIZ, rel);
    const OK = { '.log': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.svg': 'image/svg+xml' };
    if (!f.startsWith(RAIZ + path.sep) || rel.split('/').some(x => x.startsWith('.')) || !OK[path.extname(f).toLowerCase()]) { res.writeHead(403); return res.end('não permitido'); }
    let st; try { st = fs.statSync(f); } catch { res.writeHead(404); return res.end('não encontrado'); }
    if (path.extname(f).toLowerCase() === '.md' && url.searchParams.get('ver') === 'pagina') { // .md aberto como página (resumo do dia)
      const md = read(f); const pg = mdPagina(md, ((md.match(/^#\s+(.*)$/m) || [])[1] || path.basename(f)).replace(/[*`]/g, ''));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" }); return res.end(pg);
    }
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range && st.size) { const a = range[1] ? +range[1] : 0, b = range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1; res.writeHead(206, { 'Content-Type': OK[path.extname(f).toLowerCase()], 'Content-Range': `bytes ${a}-${b}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, 'Content-Security-Policy': "sandbox" }); return fs.createReadStream(f, { start: a, end: b }).pipe(res); }
    res.writeHead(200, { 'Content-Type': OK[path.extname(f).toLowerCase()], 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Content-Security-Policy': "sandbox" });
    return fs.createReadStream(f).pipe(res);
  }
  if (url.pathname === '/api/conversa' && req.method === 'GET') {
    const c = jread('conversa.json', {}); const canal = url.searchParams.get('canal');
    const ultimas = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.length ? v[v.length - 1].em : null]));
    const resumo = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.slice(-60).filter(m => m.a !== 'eu').map(m => [m.em, m.tipo || tipoDe(m.t)])]));
    return json(res, 200, { canal, msgs: canal ? (c[canal] || []).slice(-150) : [], ultimas, resumo, digitando: DIGITANDO });
  }
  if (url.pathname === '/api/conversa' && req.method === 'POST') {
    if (!/application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { erro: 'use JSON' });
    body(req).then(d => {
      const canal = typeof d.canal === 'string' && /^[\w-]{1,40}$/.test(d.canal) ? d.canal : null; const t = typeof d.texto === 'string' ? d.texto.trim() : '';
      if (!canal || !t) return json(res, 400, { erro: 'faltam dados' });
      const m = postar(canal, 'eu', t); const ag = quemResponde(canal, t);
      if (ag) responder(canal, ag);
      json(res, 200, { ok: true, msg: m, responde: ag });
    });
    return;
  }
  if (url.pathname === '/api/rodar' && req.method === 'POST') {
    if (!/application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { erro: 'use JSON' });
    body(req).then(d => {
      const rts = routines(); // a rotina pedida (a que falhou) ou, sem ela, a principal do agente
      const r = (typeof d.rotina === 'string' && rts.find(r => r.id === d.rotina && ROT_AG[r.id] === d.agente)) || rts.find(r => r.id === d.agente && ROT_AG[r.id] === d.agente) || rts.find(r => ROT_AG[r.id] === d.agente && !/-dia$/.test(r.id));
      if (!r) return json(res, 404, { erro: 'esse agente não tem rotina para rodar' });
      if (!r.ligada) return json(res, 409, { erro: 'a rotina ' + r.id + ' está desligada' });
      try { execFileSync('launchctl', ['kickstart', `gui/${process.getuid()}/${r.label}`]); json(res, 200, { ok: true, rotina: r.label }); }
      catch (e) { json(res, 500, { erro: 'não consegui iniciar a rodada' }); }
    });
    return;
  }
  if (url.pathname === '/api/pendencias/feito' && req.method === 'POST') { // risca (~~ ~~) o item no PENDENCIAS.md; a próxima conversa apaga a linha
    if (!/application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { erro: 'use JSON' });
    body(req).then(d => {
      const f = naRaiz(CFG.pendencias || 'PENDENCIAS.md'); const ls = read(f).split('\n'); const i = typeof d.linha === 'string' ? ls.indexOf(d.linha) : -1;
      if (i < 0 || !/^- /.test(ls[i]) || /^- ~~/.test(ls[i])) return json(res, 404, { erro: 'Não achei esse item (talvez já tenha mudado). Recarregue.' });
      const hoje = new Date(); ls[i] = '- ~~' + ls[i].slice(2) + '~~ (feito ' + String(hoje.getDate()).padStart(2, '0') + '/' + String(hoje.getMonth() + 1).padStart(2, '0') + ', pelo Viveiro)';
      fs.writeFileSync(f, ls.join('\n')); json(res, 200, { ok: true });
    }).catch(() => json(res, 400, { erro: 'dados inválidos' }));
    return;
  }
  if (url.pathname === '/api/vistos' && req.method === 'POST') {
    if (!/application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { erro: 'use JSON' });
    body(req).then(d => { if (typeof d.agente !== 'string' || typeof d.key !== 'string') return json(res, 400, { erro: 'faltam dados' }); const v = VISTOS(); v[d.agente.slice(0, 40)] = d.key.slice(0, 80); jwrite('vistos.json', v); json(res, 200, { ok: true }); });
    return;
  }
  if (url.pathname === '/api/falhas/resolver' && req.method === 'POST') {
    if (!/application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { erro: 'use JSON' });
    body(req).then(d => { if (typeof d.agente !== 'string' || typeof d.inicio !== 'string') return json(res, 400, { erro: 'faltam dados' }); const r = jread('falhas-resolvidas.json', []); r.push(d.agente + '|' + d.inicio); jwrite('falhas-resolvidas.json', r.slice(-500)); json(res, 200, { ok: true }); });
    return;
  }
  if (url.pathname === '/api/live') {
    try { const body = JSON.stringify(live()); res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(body); }
    catch (e) { console.error(e); res.writeHead(500); res.end('{"erro":"falha ao ler dados"}'); }
    return;
  }
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(PUBLIC, p);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('não encontrado'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', ...(/\.(html|js|webmanifest)$/.test(file) ? { 'Cache-Control': 'no-cache' } : {}) }); // página sempre conferida: o celular pega a versão nova
    res.end(data);
  });
}).listen(PORT, HOST, () => console.log(`Viveiro no ar em http://${HOST}:${PORT}`));
