#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney and Bernat Romagosa

// mblint.mjs - command line for mblint-core.js: checks .ubl and .ubp files (see --help).

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const MBLint = createRequire(import.meta.url)('./mblint-core.js');

export function loadParser(engineDir = path.join(repo, 'chromeApp/webapp/engine')) {
	// The IDE's own parser, in a context of its own: it needs no DOM to parse.
	const ctx = { console: { log() {} } };
	vm.createContext(ctx);
	vm.runInContext(fs.readFileSync(path.join(engineDir, 'mb-parser.js'), 'utf8'), ctx);
	return vm.runInContext('MB_Parser', ctx);
}

export function loadPrimitives(engineDir = path.join(repo, 'chromeApp/webapp/engine')) {
	// The VM's own op names, from the compiler's MB_OPCODE_TABLE: a spec may name
	// one of these with no `to` behind it.
	const src = fs.readFileSync(path.join(engineDir, 'mb-compiler.js'), 'utf8');
	const m = /MB_OPCODE_TABLE = \(function \(\) \{\s*const defs = `([^`]*)`/.exec(src);
	if (!m) throw new Error('MB_OPCODE_TABLE not found in mb-compiler.js');
	return m[1].split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((w) => /^[A-Za-z]/.test(w));
}

function filesUnder(p, exts = ['.ubl', '.ubp']) {
	// A folder that cannot be listed is returned as a file, so reading it reports why.
	const st = fs.statSync(p);
	if (st.isFile()) return [p];
	let entries;
	try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return [p]; }
	const out = [];
	for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const q = path.join(p, e.name);
		if (e.isDirectory()) out.push(...filesUnder(q, exts));
		else if (exts.includes(path.extname(e.name).toLowerCase())) out.push(q);
	}
	return out;
}

export function buildIndex(MB_Parser, libDir = path.join(repo, 'Libraries')) {
	const files = [];
	for (const f of filesUnder(libDir, ['.ubl'])) {
		let text;
		try { text = fs.readFileSync(f, 'utf8'); } catch (e) { continue; } // a library that cannot be read is left out
		files.push({ path: path.relative(libDir, f).split(path.sep).join('/'), text });
	}
	return MBLint.libraryIndex(files, MB_Parser);
}

export function lintFiles(paths, { MB_Parser, index, opts } = {}) {
	MB_Parser = MB_Parser || loadParser();
	index = index || buildIndex(MB_Parser);
	opts = Object.assign({ primitives: loadPrimitives() }, opts);
	const findings = [];
	for (const f of paths) {
		const rel = path.relative(process.cwd(), f) || f;
		try {
			findings.push(...MBLint.lint(fs.readFileSync(f, 'utf8'), rel, MB_Parser, index, opts));
		} catch (e) {
			// the parser runs in its own context, so its RangeError is not this one
			const reason = (e.name === 'RangeError') ? 'it is nested too deeply' : e.message;
			findings.push({ rule: 'MB000', severity: 'error', file: rel, line: 1, module: '',
				message: `could not check this file: ${reason}`,
				detail: `nothing in this file was checked (${e.message}). The other files still are.` });
		}
	}
	return findings;
}

// ***** Filtering and de-duplication (pure, so the tests can use them) *****

const RANK = { info: 0, warning: 1, error: 2 };

export function filterFindings(findings, { level = 'warning', select = [], ignore = [] } = {}) {
	const hidden = { info: 0, warning: 0, error: 0, filtered: 0 };
	const shown = [];
	const match = (rule, list) => list.some((p) => rule.startsWith(p));
	for (const f of findings) {
		if ((select.length && !match(f.rule, select)) || match(f.rule, ignore)) hidden.filtered++;
		else if (RANK[f.severity] < RANK[level]) hidden[f.severity]++;
		else shown.push(f);
	}
	return { shown, hidden };
}

export function dedupe(findings) {
	// The same finding (module, rule, message) in more than one file is one fault in
	// a library that projects embed. Keep it at the preferred file (a .ubl first)
	// and list the other files as copies. The n-th such finding of a file pairs with
	// the n-th of the preferred file, so a file with three of them collapses three.
	const keyOf = new Map(); // finding -> key
	const seen = new Map(); // file|base key -> count
	for (const f of findings) {
		if (!f.module) { keyOf.set(f, null); continue; }
		const base = [f.module, f.rule, f.message].join('\u0000');
		const n = (seen.get(f.file + '\u0000' + base) || 0) + 1;
		seen.set(f.file + '\u0000' + base, n);
		keyOf.set(f, base + '\u0000' + n);
	}
	const groups = new Map(); // key -> [findings]
	for (const f of findings) {
		const k = keyOf.get(f);
		if (k === null) continue;
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(f);
	}
	const drop = new Set();
	for (const g of groups.values()) {
		const files = new Set(g.map((f) => f.file));
		if (files.size < 2) continue;
		const rep = g.find((f) => /\.ubl$/i.test(f.file)) || g[0];
		const copies = [];
		for (const f of g) {
			if (f.file === rep.file) continue;
			drop.add(f);
			if (!copies.includes(f.file)) copies.push(f.file);
		}
		rep.copies = copies;
	}
	return { shown: findings.filter((f) => !drop.has(f)), copies: drop.size };
}

// ***** Output *****

const useColour = () => process.stdout.isTTY && !process.env.NO_COLOR;
const SGR = { error: '31', warning: '33', info: '36', bold: '1', dim: '2' };

function paint(on, kind, text) { return on ? `\x1b[${SGR[kind]}m${text}\x1b[0m` : text; }

function wrap(text, width, indent) {
	const lines = [];
	let cur = '';
	for (const w of text.split(/\s+/)) {
		if (cur && (indent.length + cur.length + 1 + w.length > width)) { lines.push(indent + cur); cur = w; }
		else cur = cur ? cur + ' ' + w : w;
	}
	if (cur) lines.push(indent + cur);
	return lines;
}

const plural = (n, word) => `${n} ${n === 1 ? word : word === 'copy' ? 'copies' : word + 's'}`;
const loc = (f) => `${f.file}:${f.line}`;

function formatConcise(findings, c) {
	return findings.map((f) => `${loc(f)}: ${paint(c, f.severity, f.severity)} ${paint(c, f.severity, f.rule)} ${f.message}` +
		(f.copies ? ` (+${plural(f.copies.length, 'copy')})` : ''));
}

function formatFull(findings, c, sourceOf) {
	const out = [];
	let file = null;
	for (const f of findings) {
		if (f.file !== file) { file = f.file; out.push(paint(c, 'bold', file)); }
		out.push(`  ${f.line}: ${paint(c, f.severity, f.severity)} ${paint(c, f.severity, f.rule)} ${f.message}`);
		const src = sourceOf(f.file)[f.line - 1];
		if (src !== undefined) out.push('    ' + paint(c, 'dim', '> ' + src.trim().slice(0, 100)));
		if (f.detail) out.push(...wrap(f.detail, 88, '    '));
		if (f.copies) {
			out.push(`    also in ${plural(f.copies.length, 'copy')}:`);
			for (const p of f.copies) out.push('      ' + p);
		}
	}
	return out;
}

function formatStatistics(findings) {
	const by = new Map();
	for (const f of findings) {
		// One row per rule and severity: MB005 and MB006 report both.
		const key = f.rule + ' ' + f.severity;
		const e = by.get(key) || { n: 0, copies: 0 };
		e.n++; e.copies += f.copies ? f.copies.length : 0;
		by.set(key, e);
	}
	const out = [];
	for (const r of MBLint.RULES) {
		for (const sev of ['error', 'warning', 'info']) {
			const e = by.get(r.id + ' ' + sev);
			if (!e) continue;
			out.push(`${String(e.n).padStart(5)}  ${r.id}  ${sev.padEnd(7)}  ${r.title}` +
				(e.copies ? `  (+${plural(e.copies, 'copy')})` : ''));
		}
	}
	return out;
}

function summaryLine({ shown, hidden, copies, nFiles, secs }) {
	const n = (sev) => shown.filter((f) => f.severity === sev).length;
	const parts = [];
	if (n('error')) parts.push(plural(n('error'), 'error'));
	if (n('warning')) parts.push(plural(n('warning'), 'warning'));
	if (n('info')) parts.push(`${n('info')} info`);
	let s = parts.length ? parts.join(', ') : 'no problems';
	const files = new Set(shown.map((f) => f.file)).size;
	if (files) s += ` in ${plural(files, 'file')}`;
	const h = [];
	for (const sev of ['error', 'warning', 'info']) if (hidden[sev]) h.push(`${hidden[sev]} ${sev}`);
	if (hidden.filtered) h.push(`${hidden.filtered} filtered`);
	if (copies) h.push(plural(copies, 'copy'));
	const total = hidden.error + hidden.warning + hidden.info + hidden.filtered + copies;
	if (total) s += ` (${total} hidden: ${h.join(', ')})`;
	return `${s}. Checked ${plural(nFiles, 'file')} in ${secs.toFixed(1)} s.`;
}

// ***** Command line *****

const HELP = `mblint: lint MicroBlocks library (.ubl) and project (.ubp) files.

usage: mblint.mjs [options] <file|folder>...

Output
  --format <f>        concise (default), full or json
  -v, --verbose       same as --format full
  -q, --quiet         findings only: no summary line
  --statistics        print a count per rule instead of the findings

Filtering
  --level <l>         lowest severity shown: error, warning (default) or info
  --select <rules>    only these rules (comma list; a prefix works: MB00)
  --ignore <rules>    hide these rules (comma list; a prefix works)

Exit status
  --strict            a shown warning fails too

Other
  --libraries <dir>   folder that 'depends' is resolved in (default: Libraries/ of this checkout)
  --explain <rule>    what a rule checks and why, with a small example
  --list-rules        list the rules
  -h, --help          this text

Exit codes
  0  no shown error     1  at least one shown error
  2  a bad option, or a file, folder or --libraries folder that does not exist

Examples
  node misc/mblint/mblint.mjs Libraries/NeoPixel.ubl
  node misc/mblint/mblint.mjs Libraries
  node misc/mblint/mblint.mjs --strict Libraries Examples
`;

class UsageError extends Error {}

export function parseArgs(argv) {
	const o = { format: 'concise', level: 'warning', select: [], ignore: [], quiet: false,
		statistics: false, strict: false, libDir: path.join(repo, 'Libraries'),
		targets: [], help: false, explain: null, listRules: false };
	const list = (v) => v.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
	for (let i = 0; i < argv.length; i++) {
		let a = argv[i], inline = null;
		const eq = /^(--[a-z-]+)=(.*)$/.exec(a);
		if (eq) { a = eq[1]; inline = eq[2]; }
		const value = () => {
			if (inline !== null) return inline;
			if (i + 1 >= argv.length) throw new UsageError(`option ${a} needs a value`);
			return argv[++i];
		};
		switch (a) {
		case '-h': case '--help': o.help = true; break;
		case '--format': o.format = value(); break;
		case '-v': case '--verbose': o.format = 'full'; break;
		case '-q': case '--quiet': o.quiet = true; break;
		case '--statistics': o.statistics = true; break;
		case '--level': o.level = value(); break;
		case '--select': o.select.push(...list(value())); break;
		case '--ignore': o.ignore.push(...list(value())); break;
		case '--strict': o.strict = true; break;
		case '--libraries': o.libDir = value(); break;
		case '--explain': o.explain = value().toUpperCase(); break;
		case '--list-rules': o.listRules = true; break;
		default:
			if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
			o.targets.push(a);
		}
	}
	if (!['concise', 'full', 'json'].includes(o.format)) throw new UsageError(`unknown format '${o.format}' (concise, full, json)`);
	if (!(o.level in RANK)) throw new UsageError(`unknown level '${o.level}' (error, warning, info)`);
	return o;
}

function explain(id) {
	const r = MBLint.RULES.find((x) => x.id === id);
	if (!r) throw new UsageError(`no rule '${id}' (see --list-rules)`);
	const ind = (t) => t.split('\n').map((l) => '    ' + l).join('\n');
	return [`${r.id}  ${r.title}  [${r.severity}]`, '', 'Checks', ...wrap(r.checks, 88, '  '), '',
		'Why it matters', ...wrap(r.why, 88, '  '), '', 'Bad', ind(r.bad), '', 'Good', ind(r.good)].join('\n');
}

function usageFailure(message) {
	console.error(`mblint: ${message}`);
	return 2;
}

function main(argv) {
	let o;
	try { o = parseArgs(argv); } catch (e) {
		if (!(e instanceof UsageError)) throw e;
		console.error(`mblint: ${e.message}\nTry 'mblint.mjs --help'.`);
		return 2;
	}
	if (o.help) { process.stdout.write(HELP); return 0; }
	if (o.listRules) {
		for (const r of MBLint.RULES) console.log(`${r.id}  ${r.severity.padEnd(7)}  ${r.title}`);
		return 0;
	}
	if (o.explain) {
		try { console.log(explain(o.explain)); return 0; } catch (e) {
			console.error(`mblint: ${e.message}`);
			return 2;
		}
	}
	if (o.targets.length === 0) { console.error(HELP.split('\n').slice(0, 3).join('\n') + "\nTry 'mblint.mjs --help'."); return 2; }

	const t0 = Date.now();
	for (const t of o.targets) {
		if (!fs.existsSync(t)) return usageFailure(`cannot read '${t}': no such file or folder`);
	}
	let libFiles = [];
	try {
		if (fs.statSync(o.libDir).isDirectory()) libFiles = filesUnder(o.libDir, ['.ubl']).filter((f) => f.endsWith('.ubl'));
	} catch (e) { /* reported below */ }
	if (libFiles.length === 0) return usageFailure(`--libraries '${o.libDir}' is not a folder of .ubl files`);
	const MB_Parser = loadParser();
	const index = buildIndex(MB_Parser, o.libDir);
	const files = o.targets.flatMap((t) => filesUnder(t));
	const findings = lintFiles(files, { MB_Parser, index });
	const { shown: kept, hidden } = filterFindings(findings, o);
	const { shown, copies } = dedupe(kept);
	const secs = (Date.now() - t0) / 1000;

	const c = useColour();
	const srcCache = new Map();
	const sourceOf = (f) => {
		if (!srcCache.has(f)) {
			try { srcCache.set(f, fs.readFileSync(f, 'utf8').split(/\r\n|\r|\n/)); } catch (e) { srcCache.set(f, []); }
		}
		return srcCache.get(f);
	};
	let lines;
	if (o.statistics) lines = formatStatistics(shown);
	else if (o.format === 'json') {
		lines = [JSON.stringify(shown.map((f) => Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'module'))), null, 1)];
	} else if (o.format === 'full') lines = formatFull(shown, c, sourceOf);
	else lines = formatConcise(shown, c);
	if (lines.length) console.log(lines.join('\n'));
	if (!o.quiet && (o.format !== 'json')) {
		console.error(summaryLine({ shown, hidden, copies, nFiles: files.length, secs }));
	}
	return shown.some((f) => f.severity === 'error' || (o.strict && f.severity === 'warning')) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = main(process.argv.slice(2));
}
