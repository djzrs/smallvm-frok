// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney and Bernat Romagosa

// test.mjs - tests for mblint; run with: node --test misc/mblint/test.mjs
// Each fixture pair: the bad file raises its rule, the clean twin raises nothing.
// A bad file may also raise the rules its fault causes downstream (listed).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadParser, loadPrimitives, buildIndex, lintFiles, filterFindings, dedupe, parseArgs } from './mblint.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, 'fixtures');
const MBLint = createRequire(import.meta.url)('./mblint-core.js');
const MB_Parser = loadParser();
const index = buildIndex(MB_Parser);
const primitives = loadPrimitives();
const rulesOf = (file) => lintFiles([path.join(dir, file)], { MB_Parser, index }).map((f) => f.rule);
const lintText = (text, name = 'x.ubl') => MBLint.lint(text, name, MB_Parser, index, { primitives });

// Rules a fault causes downstream, allowed beside the one under test.
const consequences = {
	'MB007-swallowing-quote': ['MB009', 'MB003', 'MB005'],
	'MB007-prose-swallows-variables': ['MB009', 'MB003', 'MB005'],
	'MB007-description-before-spec': ['MB003'],
	'MB007-description-before-variables': ['MB003', 'MB005'],
	'MB007-description-before-to': ['MB008'],
	'MB007-spec-before-spec': ['MB003'],
};

const pairs = fs.readdirSync(dir).filter((f) => f.endsWith('.bad.ubl')).map((f) => f.slice(0, -'.bad.ubl'.length)).sort();

for (const name of pairs) {
	const rule = name.slice(0, 5);
	test(`${name}: bad raises ${rule}`, () => {
		const got = rulesOf(name + '.bad.ubl');
		assert.ok(got.includes(rule), `expected ${rule}, got [${got}]`);
		const extra = got.filter((r) => (r !== rule) && !(consequences[name] || []).includes(r));
		assert.deepEqual(extra, [], `unexpected rules beside ${rule}`);
	});
	test(`${name}: clean twin is clean`, () => {
		assert.deepEqual(rulesOf(name + '.clean.ubl'), []);
	});
}

test('a missing quote swallows a variables line: MB007 points at the variables line', () => {
	const file = path.join(dir, 'MB007-prose-swallows-variables.bad.ubl');
	const f = lintFiles([file], { MB_Parser, index }).find((x) => x.rule === 'MB007');
	assert.match(fs.readFileSync(file, 'utf8').split('\n')[f.line - 1], /^variables /);
});

// ***** Rule details *****

const mod = (body) => 'module Fixture Output\nauthor test\nversion 1 0\n' + body;
const only = (findings, rule) => findings.filter((f) => f.rule === rule);

test('MB005: a common name that another library declares is still undeclared', () => {
	const got = only(lintText(mod("  spec ' ' 'fx_f' 'fx f'\nto fx_f {\n  say x\n}\n")), 'MB005');
	assert.equal(got.length, 1);
	assert.equal(got[0].severity, 'error');
	assert.match(got[0].message, /^'x' is undeclared$/);
});

test("MB005: a '_' global of a library not in depends is a warning that names it", () => {
	const got = only(lintText(mod("  spec 'r' 'fx_f' 'fx f'\nto fx_f {\n  return _np_pin\n}\n")), 'MB005');
	assert.equal(got.length, 1);
	assert.equal(got[0].severity, 'warning');
	assert.match(got[0].message, /global of 'NeoPixel'/);
});

test("MB005: a '_' global of a library not in depends that is set here is a warning that names it", () => {
	const got = only(lintText(mod("  spec 'r' 'fx_f' 'fx f'\nto fx_f {\n  _np_pin = 3\n  return _np_pin\n}\n")), 'MB005');
	assert.equal(got.length, 1);
	assert.equal(got[0].severity, 'warning');
	assert.match(got[0].message, /^'_np_pin' is set but not declared; it is a global of 'NeoPixel'$/);
	assert.match(got[0].detail, /Add it to 'variables' to keep its value \(it is still the same global as in 'NeoPixel'/);
});

test("MB005: a '_' global that several libraries declare names each of them", () => {
	const got = only(lintText(mod("  spec 'r' 'fx_f' 'fx f'\nto fx_f {\n  return _toneLoopOverhead\n}\n")), 'MB005');
	assert.equal(got.length, 1);
	assert.match(got[0].message, /is a global of 'AMRadioTone' and 'Tone', which/);
});

test('MB005: a name only updated with += is a warning; = or local clears it', () => {
	const inc = only(lintText(mod("  spec ' ' 'fx_f' 'fx f'\nto fx_f {\n  n += 1\n}\n")), 'MB005');
	assert.equal(inc.length, 1);
	assert.equal(inc[0].severity, 'warning');
	assert.match(inc[0].message, /only updated with \+=, so it starts at 0 on every call/);
	assert.equal(only(lintText(mod("  spec ' ' 'fx_f' 'fx f'\nto fx_f {\n  n = 0\n  n += 1\n}\n")), 'MB005').length, 0);
	assert.equal(only(lintText(mod("  spec ' ' 'fx_f' 'fx f'\nto fx_f {\n  local 'n' 0\n  n += 1\n}\n")), 'MB005').length, 0);
});

test("MB013: a 'local' anywhere in the function or a 'for' clears it; MB005 cases are not repeated", () => {
	const fn = (body) => only(lintText(mod("  spec ' ' 'fx_f' 'fx f'\nto fx_f {\n" + body + '}\n')), 'MB013');
	assert.equal(fn('  n = 1\n  say n\n').length, 1);
	assert.equal(fn('  n = 1\n  say n\n  local n 2\n').length, 0);
	assert.equal(fn('  for n 3 {\n    n = (n * 2)\n  }\n').length, 0);
	assert.equal(fn('  _n = 1\n  say _n\n').length, 0); // MB005
	assert.equal(fn('  n += 1\n').length, 0); // MB005
	const r = MBLint.RULES.find((x) => x.id === 'MB013');
	assert.equal(only(lintText(mod(r.bad + '\n')), 'MB013').length, 1);
	assert.deepEqual(only(lintText(mod(r.good + '\n')), 'MB013'), []);
});

test('MB007: the --explain example raises it, and its good version does not', () => {
	const r = MBLint.RULES.find((x) => x.id === 'MB007');
	assert.ok(only(lintText(mod(r.bad + '\n')), 'MB007').length === 1);
	assert.deepEqual(lintText(mod(r.good + '\n')), []);
});

test('MB007: a closed multi-line description with declaration-like lines is not a hit', () => {
	const text = mod("description 'Changes:\nversion 2 0\nadds the go block.\ntags led display\n'\n" +
		"  spec ' ' 'go' 'go'\nto go {\n  say 1\n}\n");
	assert.deepEqual(lintText(text), []);
});

test('MB001: an unclosed body says a }, ) or quote is missing and points at where it starts', () => {
	const text = mod("  spec ' ' 'f' 'f'\nto f {\n  say (1 + 2\n}\n  spec ' ' 'g' 'g'\nto g {\n  say 2\n}\n");
	const got = only(lintText(text), 'MB001');
	assert.equal(got[0].line, 5);
	assert.match(got[0].message, /never closed: a \}, \) or closing quote is missing/);
	assert.ok(got.slice(1).every((f) => /\(line 5\): a \}, \) or closing quote above is missing/.test(f.message)));
});

test('MB006: no undeclared menu after a parse failure, where the choices may be unread', () => {
	const text = mod("  spec ' ' 'f' 'f _' 'str.m'\nto f a {\n  say a\n\nchoices m x y\n");
	assert.deepEqual(only(lintText(text), 'MB006'), []);
});

test('MB009: a byte order mark is named, not shown as an invisible character', () => {
	const got = lintText('﻿' + mod("description 'x'\n"));
	assert.match(got[0].message, /byte order mark \(U\+FEFF\) before 'module'/);
});

test("malformed lines never print 'undefined' or 'null'", () => {
	for (const text of ['to', 'to nil {}', 'spec', "spec ' '", 'to f {\n  say (v)\n}', 'to f {\n  say (v 3)\n}']) {
		for (const f of lintText(mod(text + '\n'))) assert.doesNotMatch(f.message + f.detail, /undefined|null/, text);
	}
	assert.equal(only(lintText(mod('to\n')), 'MB008').length, 1);
});

test("a project's first module is its own code: no MB003, no MB010", () => {
	const text = "module main\nauthor unknown\nversion 1 0\n\nscript 10 10 {\n  sendBroadcast (join 'a' 1)\n}\n\nto helper {\n  say 1\n}\n";
	assert.deepEqual(lintText(text, 'p.ubp').map((f) => f.rule), []);
	assert.deepEqual(lintText('projectName x\n\n' + text, 'p.ubp').map((f) => f.rule), []);
});

// ***** Command line *****

const cli = path.join(here, 'mblint.mjs');
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const fx = (name) => path.join(dir, name);
const infoAndErrors = fx('MB010-computed-broadcast.bad.ubl');
const warnOnly = fx('MB003-function-without-spec.bad.ubl');
const errOnly = fx('MB002-spec-without-function.bad.ubl');
const clean = fx('MB002-spec-without-function.clean.ubl');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mblint-'));

test('every finding has a short message and a detail; MB010 is info', () => {
	const all = lintFiles([fx('MB007-prose-swallows-variables.bad.ubl'), infoAndErrors, warnOnly, errOnly], { MB_Parser, index });
	for (const f of all) {
		assert.ok(f.message && f.message.length < 120, f.message);
		assert.ok(f.detail && f.detail.length > f.message.length, 'detail for ' + f.rule);
	}
	assert.ok(all.filter((f) => f.rule === 'MB010').every((f) => f.severity === 'info'));
});

test('level filter hides info by default and shows it with --level info', () => {
	const all = lintFiles([infoAndErrors], { MB_Parser, index });
	assert.ok(all.some((f) => f.severity === 'info'));
	const dflt = filterFindings(all, parseArgs([]));
	assert.ok(!dflt.shown.some((f) => f.severity === 'info'));
	assert.equal(dflt.hidden.info, all.filter((f) => f.severity === 'info').length);
	assert.ok(!run(infoAndErrors).stdout.includes('MB010'));
	assert.ok(run('--level', 'info', infoAndErrors).stdout.includes('MB010'));
});

test('--select and --ignore take prefixes', () => {
	const all = lintFiles([fx('MB007-prose-swallows-variables.bad.ubl')], { MB_Parser, index });
	const sel = filterFindings(all, { level: 'info', select: ['MB00'] }).shown;
	assert.ok(sel.length && sel.every((f) => f.rule.startsWith('MB00')));
	assert.equal(filterFindings(all, { level: 'info', ignore: ['MB0'] }).shown.length, 0);
	assert.equal(run('--select', 'MB005', warnOnly).status, 0); // the MB003 is filtered, so nothing fails
});

test('dedupe collapses one library finding in two files into one with copies', () => {
	const tmp = tmpDir();
	const text = fs.readFileSync(errOnly, 'utf8');
	fs.writeFileSync(path.join(tmp, 'a.ubp'), 'module main\n\n' + text);
	fs.writeFileSync(path.join(tmp, 'b.ubl'), text);
	const got = lintFiles([path.join(tmp, 'a.ubp'), path.join(tmp, 'b.ubl')], { MB_Parser, index });
	assert.equal(got.filter((f) => f.rule === 'MB002').length, 2);
	const d = dedupe(got);
	const kept = d.shown.filter((f) => f.rule === 'MB002');
	assert.equal(kept.length, 1);
	assert.match(kept[0].file, /b\.ubl$/); // a .ubl is preferred
	assert.equal(kept[0].copies.length, 1);
	assert.equal(d.copies, 1);
	assert.match(run(path.join(tmp, 'a.ubp'), path.join(tmp, 'b.ubl')).stdout, /\(\+1 copy\)/);
	assert.match(run(path.join(tmp, 'a.ubp')).stdout, /MB002/); // a single .ubp shows it
	fs.rmSync(tmp, { recursive: true });
});

test("dedupe never merges two projects' own code", () => {
	const tmp = tmpDir();
	const text = 'module main\nauthor unknown\nversion 1 0\n\nscript 10 10 {\n  say counter\n}\n';
	fs.writeFileSync(path.join(tmp, 'one.ubp'), text);
	fs.writeFileSync(path.join(tmp, 'two.ubp'), text);
	const d = dedupe(lintFiles([path.join(tmp, 'one.ubp'), path.join(tmp, 'two.ubp')], { MB_Parser, index }));
	assert.equal(d.shown.filter((f) => f.rule === 'MB005').length, 2);
	assert.equal(d.copies, 0);
	fs.rmSync(tmp, { recursive: true });
});

test('a file that cannot be checked gives MB000 and the run goes on', () => {
	const tmp = tmpDir();
	fs.writeFileSync(path.join(tmp, 'a-deep.ubl'), 'to f {\n' + 'if true {\n'.repeat(3000) + '}\n'.repeat(3001));
	fs.copyFileSync(errOnly, path.join(tmp, 'b-err.ubl'));
	const r = run(tmp);
	assert.equal(r.status, 1);
	assert.match(r.stdout, /a-deep\.ubl:1: error MB000 could not check this file: it is nested too deeply/);
	assert.match(r.stdout, /b-err\.ubl:\d+: error MB002/);
	const unreadable = path.join(tmp, 'c-unreadable.ubl');
	fs.writeFileSync(unreadable, 'module X\n');
	fs.chmodSync(unreadable, 0);
	let canRead = true;
	try { fs.readFileSync(unreadable); } catch (e) { canRead = false; }
	if (!canRead) assert.match(run(tmp).stdout, /c-unreadable\.ubl:1: error MB000 could not check this file: /);
	fs.rmSync(tmp, { recursive: true, force: true });
});

test('exit codes: 0, 1, 2, --strict', () => {
	assert.equal(run(clean).status, 0);
	assert.equal(run(errOnly).status, 1);
	assert.equal(run(warnOnly).status, 0);
	assert.equal(run('--strict', warnOnly).status, 1);
	assert.equal(run('--bogus', clean).status, 2);
	assert.equal(run(path.join(dir, 'no-such-file.ubl')).status, 2);
	assert.equal(run('--level', 'error', '--strict', warnOnly).status, 0); // filtering applies to the exit code
});

test('--libraries that does not exist or holds no .ubl exits 2', () => {
	const r = run('--libraries', path.join(dir, 'no-such-folder'), clean);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /is not a folder of \.ubl files/);
	const tmp = tmpDir();
	assert.equal(run('--libraries', tmp, clean).status, 2);
	fs.rmSync(tmp, { recursive: true });
	assert.equal(run('--libraries', dir, clean).status, 0);
});

test('formats: json, full, explain, help', () => {
	const j = JSON.parse(run('--format', 'json', errOnly).stdout);
	assert.ok(j[0].rule && j[0].message && j[0].detail && j[0].severity && j[0].line);
	assert.equal(j[0].module, undefined);
	assert.match(run('-v', errOnly).stdout, /^ {2}\d+: error MB002 /m);
	assert.match(run('--explain', 'MB005').stdout, /undeclared/);
	assert.equal(run('--explain', 'MB999').status, 2);
	assert.match(run('--help').stdout, /Exit codes/);
});
