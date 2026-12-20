// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Copyright 2026 John Maloney and Bernat Romagosa

// mblint-core.js - checks MicroBlocks library (.ubl) and project (.ubp) text.
//
// Text in, findings out, with no file system, so it can also run in the IDE. It
// parses with the IDE's own MB_Parser (engine/mb-parser.js), passed in by the caller.
// A finding is {rule, severity: 'error'|'warning'|'info', file, line, message, detail}.

(function (root) {
	'use strict';

	// Top-level keywords the loader acts on (MB_Module.loadFromCmds and
	// MB_Project.parseProject). Any other is ignored without a word.
	const TOP_KEYWORDS = new Set([
		'module', 'version', 'author', 'depends', 'implements', 'tags',
		'description', 'choices', 'variables', 'sharedVariables', 'space',
		'advanced', 'spec', 'to', 'script', 'projectName']);

	// Declarations that never belong inside a function or script body.
	const NOT_IN_BODY = new Set(['to', 'spec', 'script', 'variables', 'choices']);

	// Menus the IDE builds itself (InputSlotMorph.mbMenu, mb-slots.js), so a
	// spec may name them with no `choices` line. A 'range1-8' menu is a
	// generated range.
	const BUILTIN_MENUS = new Set([
		'buttonMenu', 'pullMenu', 'typesMenu', 'itemOfMenu', 'replaceItemMenu',
		'allVarsMenu', 'broadcastMenu', 'functionNameMenu']);

	// Calls whose first argument names a function or broadcast. When it is not
	// a string constant the IDE's unusedFunctions gives up and keeps them all.
	const DYNAMIC_CALLS = new Set(['sendBroadcast', 'callCustomCommand', 'callCustomReporter']);

	// Keywords that, at the start of a line inside a string, suggest the string
	// swallowed a declaration (MB007), each with the shape a whole declaration has.
	const DECL_SHAPES = {
		variables: /^variables( +('[^']*'|[^\s']+))+\s*$/,
		spec: /^\s*spec +'[ rh]' +'/,
		choices: /^choices +('[^']*'|[^\s']+)( +('[^']*'|[^\s']+))*\s*$/,
		to: /^to +('[^']*'|[^\s']+)( +[^\s']+)* *\{\s*$/,
		script: /^script +-?\d+ +-?\d+ /,
		depends: /^depends +('[^']*'|[^\s']+)( +('[^']*'|[^\s']+))*\s*$/,
		module: /^module +('[^']*'|[^\s']+)( +[^\s']+)?\s*$/,
		version: /^version +\d+ +\d+\s*$/,
		author: /^author +'/,
		description: /^description +'/,
		tags: /^tags( +('[^']*'|[^\s']+))+\s*$/,
	};
	const MB007_KEYWORDS = Object.keys(DECL_SHAPES);

	// ***** Parsing with positions *****

	const parserClasses = new WeakMap();

	function positionParserClass(MB_Parser) {
		if (parserClasses.has(MB_Parser)) return parserClasses.get(MB_Parser);
		class PositionParser extends MB_Parser {
			constructor(src, fileName) {
				super(src, fileName);
				this.lineOf = new WeakMap(); // command or command list -> line it starts on
				this.strings = []; // {line, text, depth, top, closedAtEnd}
				this.errors = []; // {line, problem}
				this.depth = 0;
				this.topIndex = 0;
				this.lastTop = null;
			}
			readCmd(isReporter) {
				this.skipWhiteSpace(); // readCmd's own first step; repeating it moves nothing
				const line = this.lineNumber;
				const atTop = (this.depth === 0);
				if (isReporter) this.depth++;
				const r = super.readCmd(isReporter);
				if (isReporter) this.depth--;
				if (Array.isArray(r)) this.lineOf.set(r, line);
				if (atTop) { this.lastTop = r; this.lastTopLine = line; }
				return r;
			}
			readCmdList() {
				const line = this.lineNumber;
				this.depth++;
				const r = super.readCmdList();
				this.depth--;
				this.lineOf.set(r, line);
				return r;
			}
			readString() {
				const line = this.lineNumber;
				const errs = this.errors.length;
				const s = super.readString();
				// closedAtEnd: closed by a quote with nothing after it on its line
				let i = this.bufPos;
				while ((i < this.bufSize) && ((this.buf[i] === ' ') || (this.buf[i] === '\t'))) i++;
				const closedAtEnd = (this.errors.length === errs) && ((i >= this.bufSize) || /[\r\n]/.test(this.buf[i]));
				this.strings.push({ line, text: s, depth: this.depth, top: this.topIndex, closedAtEnd });
				return s;
			}
			parseError(problem) {
				// recorded, not logged; the problems array is kept as the parser keeps it
				this.errors.push({ line: this.lineNumber, problem });
				this.problems.push(problem);
			}
		}
		parserClasses.set(MB_Parser, PositionParser);
		return PositionParser;
	}

	function parse(text, fileName, MB_Parser) {
		// MB_Parser.parse, run on a PositionParser. Same loop: stop at the first
		// top-level command that cannot be read.
		const Cls = positionParserClass(MB_Parser);
		const p = new Cls(text, fileName);
		const cmds = [];
		let failed = null;
		while (!p.atEnd()) {
			p.lastTop = null;
			const reported = p.errors.length;
			const tree = p.nextParseTree(false);
			if (!tree) {
				if (p.errors.length > reported) {
					failed = { line: p.lastTopLine || p.lineNumber, partial: p.lastTop, errors: p.errors.slice(reported) };
				}
				break;
			}
			cmds.push(tree);
			p.topIndex++;
		}
		return { cmds, lineOf: p.lineOf, strings: p.strings, errors: p.errors, failed, text };
	}

	// ***** Parse tree helpers *****

	const isCmdList = (a) => Array.isArray(a) && ((a.length === 0) || Array.isArray(a[0]));
	const isQuoted = (x) => (typeof x === 'string') && (x[0] === "'");
	const unquote = (x) => (isQuoted(x) ? x.slice(1, -1) : x);
	const str = (x) => String(unquote(x));
	const isName = (x) => (typeof x === 'string') || (typeof x === 'number');

	function walkCmds(list, f, lineOf, outerLine) {
		// Call f(cmd, line) on every command and reporter inside a command list.
		if (!Array.isArray(list)) return;
		for (const cmd of list) walkCmd(cmd, f, lineOf, outerLine);
	}

	function walkCmd(cmd, f, lineOf, outerLine) {
		if (!Array.isArray(cmd)) return;
		const line = lineOf.get(cmd) || outerLine;
		f(cmd, line);
		for (const arg of cmd.slice(1)) {
			if (isCmdList(arg)) walkCmds(arg, f, lineOf, line);
			else if (Array.isArray(arg)) walkCmd(arg, f, lineOf, line);
		}
	}

	function functionParts(cmd) {
		// As MB_Module.loadFunctions: the last argument is the body when it is a
		// command list; every argument between the name and the body is a parameter.
		const last = cmd[cmd.length - 1];
		const hasBody = (cmd.length > 2) && isCmdList(last);
		const end = hasBody ? cmd.length - 1 : cmd.length;
		const params = [];
		for (let i = 2; i < end; i++) params.push(str(cmd[i]));
		return { name: str(cmd[1]), params, body: hasBody ? last : null };
	}

	function scriptBody(cmd) {
		return isCmdList(cmd[3]) ? cmd[3] : (Array.isArray(cmd[3]) ? [cmd[3]] : null);
	}

	function isParkedHat(cmd) {
		// A project saves where a function's definition hat sits as a script
		// whose first block is `to <name> ... {}` (MB_Project.buildDefinitionHats).
		const body = scriptBody(cmd);
		return Boolean(body && body.length > 0 && Array.isArray(body[0]) && (body[0][0] === 'to'));
	}

	// ***** Modules *****

	function modulesOf(parsed, isProject) {
		// One entry per module, split as MB_Project.splitCmdListIntoModules does: a
		// new one starts at every `module` command. In a library, text before the first
		// `module` is a main module; in a project the first module is main, whatever its name.
		const mods = [];
		let cur = null;
		for (const cmd of parsed.cmds) {
			const isModule = Array.isArray(cmd) && (cmd[0] === 'module');
			const onlyName = cur && isProject && (mods.length === 1) && cur.cmds.every((c) => Array.isArray(c) && (c[0] === 'projectName'));
			if (!cur || (isModule && !onlyName)) {
				cur = { cmds: [], isMain: isProject ? (mods.length === 0) : !isModule };
				mods.push(cur);
			}
			cur.cmds.push(cmd);
		}
		return mods.map((m) => summarise(m, parsed));
	}

	function summarise(mod, parsed) {
		const lineOf = parsed.lineOf;
		const s = {
			name: mod.isMain ? 'main' : str(mod.cmds[0][1]),
			unnamed: [], // {keyword, line} for a 'to' or 'spec' with no name
			isMain: mod.isMain,
			cmds: mod.cmds,
			vars: new Map(), // name -> line
			choices: [], // {name, line}
			specs: [], // {op, specString, slotTypes, line}
			funcs: [], // {name, params, body, line}
			scripts: [], // {body, line}
			deps: [], // {name, line}
			implements: [],
		};
		for (const cmd of mod.cmds) {
			if (!Array.isArray(cmd)) continue;
			const line = lineOf.get(cmd);
			const k = cmd[0];
			if ((k === 'variables') || (k === 'sharedVariables')) {
				for (const v of cmd.slice(1)) if (!s.vars.has(str(v))) s.vars.set(str(v), line);
			} else if (k === 'choices') {
				if (cmd.length >= 2) s.choices.push({ name: str(cmd[1]), line });
			} else if (((k === 'spec') && !isName(cmd[2])) || ((k === 'to') && !isName(cmd[1]))) {
				s.unnamed.push({ keyword: k, line });
			} else if (k === 'spec') {
				const op = str(cmd[2]);
				s.specs.push({
					op, line,
					specString: (cmd.length > 3) ? str(cmd[3]) : op,
					slotTypes: (cmd.length > 4) ? str(cmd[4]) : '',
				});
			} else if (k === 'to') {
				s.funcs.push(Object.assign(functionParts(cmd), { line }));
			} else if (k === 'script') {
				if (!isParkedHat(cmd)) s.scripts.push({ body: scriptBody(cmd), line });
			} else if (k === 'depends') {
				for (const d of cmd.slice(1)) s.deps.push({ name: String(str(d)), line });
			} else if (k === 'implements') {
				for (const d of cmd.slice(1)) s.implements.push(String(str(d)));
			}
		}
		return s;
	}

	// ***** Library index (for depends, globals and menus across files) *****

	function libraryIndex(files, MB_Parser) {
		// files: [{path, text}] with path relative to Libraries/, e.g.
		// 'Robots/CoCube Module.ubl'. Answers the modules a dependency name finds.
		const entries = [];
		for (const f of files) {
			const parsed = parse(f.text, f.path, MB_Parser);
			const mods = modulesOf(parsed, false).filter((m) => !m.isMain);
			entries.push({ path: f.path, mods });
		}
		return { entries };
	}

	function resolveDependency(index, dep) {
		// As MB_Editor.importEmbeddedLibrary and findLibraryFile: a leading
		// underscore asks for an implementation library; the name matches a
		// shipped file whose path ends in '/<name>.ubl'. A web address is fetched,
		// which this lint does not do.
		if (/^https?:/.test(dep)) return { remote: true };
		const wanted = dep.startsWith('_') ? dep.slice(1) : dep;
		const suffix = '/' + wanted + '.ubl';
		for (const e of index.entries) {
			if (('/' + e.path).endsWith(suffix)) return { entry: e };
		}
		const implementer = index.entries.find((e) => e.mods.some((m) => m.implements.includes(wanted)));
		return { implementer };
	}

	function dependencyClosure(index, mod, seen = new Set()) {
		// Modules reachable through `depends`, transitively.
		const out = [];
		for (const d of mod.deps) {
			const r = resolveDependency(index, d.name);
			if (!r.entry || seen.has(r.entry.path)) continue;
			seen.add(r.entry.path);
			for (const m of r.entry.mods) {
				out.push(m);
				out.push(...dependencyClosure(index, m, seen));
			}
		}
		return out;
	}

	function globalOwner(index, name, mod) {
		// The libraries in the index that declare this global, other than mod itself, as
		// text such as "'Tone' and 'AMRadioTone'", or null. AMRadioTone declares Tone's globals
		// so the two share them, so naming only the first would name the wrong one.
		if (!index.globals) {
			index.globals = new Map();
			for (const e of index.entries) for (const m of e.mods) for (const v of m.vars.keys()) {
				const owners = index.globals.get(v) || [];
				if (!owners.includes(m.name)) owners.push(m.name);
				index.globals.set(v, owners);
			}
		}
		const owners = (index.globals.get(name) || []).filter((o) => o !== mod.name).map((o) => `'${o}'`);
		if (!owners.length) return null;
		return owners.length === 1 ? owners[0] : `${owners.slice(0, -1).join(', ')} and ${owners.at(-1)}`;
	}

	// ***** Rule table *****
	// One table: --explain, --list-rules and the README read it. `severity` is the
	// usual one; a rule may raise a finding at a lower one when the case is milder.

	const RULES = [
		{ id: 'MB000', severity: 'error', title: 'file could not be checked',
			checks: 'A file that cannot be read, or that the checker itself fails on (for example blocks nested thousands deep).',
			why: 'Nothing in the file was checked; the other files still are.',
			bad: '(an unreadable file)', good: '(a readable file)' },
		{ id: 'MB001', severity: 'error', title: 'declaration inside a body, or a body never closed',
			checks: "A 'to', 'spec', 'script', 'variables' or 'choices' that sits inside a function or script body, or a body that is never closed because a '}', ')' or closing quote is missing.",
			why: 'The loader drops the unclosed definition and everything after it, so blocks silently vanish.',
			bad: "to foo {\n  say 1\nto bar {\n  say 2\n}", good: "to foo {\n  say 1\n}\nto bar {\n  say 2\n}" },
		{ id: 'MB002', severity: 'error', title: 'spec with no function',
			checks: "A 'spec' line whose operation has no 'to' definition and is not a VM primitive.",
			why: 'The block appears in the palette and does nothing, or fails, when run.',
			bad: "spec ' ' 'blink' 'blink'", good: "spec ' ' 'blink' 'blink'\nto blink { ... }" },
		{ id: 'MB003', severity: 'warning', title: 'function with no spec',
			checks: "A function with no spec that is not named with a leading '_' and is not called from the module.",
			why: 'It shows no block, so it is dead code or a helper that should be marked private.',
			bad: 'to blink { ... }', good: 'to _blink { ... }   (or add a spec line)' },
		{ id: 'MB004', severity: 'error', title: 'duplicate definition',
			checks: "The same function (error), spec or 'choices' name (warning) defined twice in one module.",
			why: 'The loader keeps only the last one, so the first is dead.',
			bad: 'to f { ... }\nto f { ... }', good: 'to f { ... }' },
		{ id: 'MB005', severity: 'error', title: 'undeclared variable',
			checks: "A variable that is not a parameter, a local or a 'variables' global. Error when it is read and never set. Warning when it is only updated with '+=', when it is set but not declared and looks like a global ('_' prefix, a case twin, or read elsewhere), or when it is a '_' global of a library not in 'depends', read or set.",
			why: 'An undeclared read is always 0. An undeclared set compiles as a local that restarts at 0 on every call, and a misspelt or mis-cased name is a different variable.',
			bad: "variables _np_hasWhite\nto f { if _np_haswhite { ... } }", good: "variables _np_hasWhite\nto f { if _np_hasWhite { ... } }" },
		{ id: 'MB006', severity: 'error', title: 'menu that is not declared',
			checks: "A slot type 'str.menuName' with no 'choices menuName' in the file or its dependencies (error), or a menu named 'nil' (warning).",
			why: 'The slot shows an arrow that opens an empty menu.',
			bad: "spec ' ' 'go' 'go _' 'str.speeds'", good: "choices speeds slow fast\nspec ' ' 'go' 'go _' 'str.speeds'" },
		{ id: 'MB007', severity: 'error', title: 'string swallowed a declaration',
			checks: "A quoted string outside any body that runs on over a declaration line, which means a closing quote is missing or a quote inside was not doubled.",
			why: 'The loader reads that declaration as text and skips it, often with the rest of the file.',
			bad: "description 'Blinks a light\n  spec ' ' 'blink' 'blink'\nto blink {\n  say 1\n}",
			good: "description 'Blinks a light'\n  spec ' ' 'blink' 'blink'\nto blink {\n  say 1\n}" },
		{ id: 'MB008', severity: 'error', title: 'syntax error',
			checks: 'A line the parser cannot read, at the top level or inside a body.',
			why: 'At the top level the loader stops reading there. Inside a body it only logs to the console and loads the body wrong or empty.',
			bad: 'to f {\n  say (1 + )\n}', good: 'to f {\n  say (1 + 2)\n}' },
		{ id: 'MB009', severity: 'warning', title: 'unknown top-level keyword',
			checks: "A top-level line that does not start with a keyword the loader knows, or a 'projectName' that is not the first line.",
			why: 'The loader ignores it without a word. A run of them is usually one escaped string.',
			bad: "descripton 'A library'", good: "description 'A library'" },
		{ id: 'MB010', severity: 'info', title: 'computed broadcast or call name',
			checks: "sendBroadcast, callCustomCommand or callCustomReporter with a name that is not a quoted constant, in library code.",
			why: 'The IDE can no longer tell which functions are unused, so it sends all of them to the board. Often intended (dispatch by design).',
			bad: "to _go n {\n  sendBroadcast (join 'go' n)\n}", good: "to _go n {\n  sendBroadcast 'go'\n}" },
		{ id: 'MB011', severity: 'error', title: 'depends names no library',
			checks: "A 'depends' entry that matches no file in Libraries/ (error), or that only an implementing library satisfies (warning).",
			why: 'The IDE silently loads nothing for it, so what the library relies on is missing.',
			bad: 'depends Servos', good: 'depends Servo' },
		{ id: 'MB012', severity: 'error', title: 'spec and function disagree on inputs',
			checks: "A spec with more input slots than the function has parameters (error), or fewer slots than parameters when the extra ones are used (warning).",
			why: 'Extra slot values are thrown away; extra parameters are always 0 from the block.',
			bad: "spec ' ' 'f' 'f _ _'\nto f a { ... }", good: "spec ' ' 'f' 'f _ _'\nto f a b { ... }" },
		{ id: 'MB013', severity: 'warning', title: "local with no 'local' block",
			checks: "A name set in a function or script that has no 'local' or 'for' for it there and is not a parameter or a global, when MB005 does not already report it. The 'local' block may come anywhere in the function, before or after the uses.",
			why: 'It compiles as a local, so it works, but nothing says a local was meant: a misspelt or forgotten global looks exactly the same.',
			bad: "to f p {\n  n = (p * 2)\n  return n\n}", good: "to f p {\n  local 'n' (p * 2)\n  return n\n}" },
	];

	// ***** Rules *****

	function lint(text, fileName, MB_Parser, index, opts = {}) {
		const findings = [];
		let curModule = ''; // the named module a finding is in; '' for the main module, which no other file copies
		const add = (rule, severity, line, message, detail) =>
			findings.push({ rule, severity, file: fileName, line: line || 1, message, detail, module: curModule });
		const isProject = /\.ubp$/i.test(fileName);
		index = index || { entries: [] };
		const primitives = new Set(opts.primitives || []);

		const parsed = parse(text, fileName, MB_Parser);
		const lineOf = parsed.lineOf;
		const mods = modulesOf(parsed, isProject);

		// MB001 / MB008: what the parser could not read.
		const errorLines = new Set();
		if (parsed.failed) {
			const partial = parsed.failed.partial;
			const unclosed = parsed.failed.errors.some((e) => /Missing closing bracket/.test(e.problem));
			if (unclosed && Array.isArray(partial) && ((partial[0] === 'to') || (partial[0] === 'script'))) {
				const what = (partial[0] === 'to') ? `function '${str(partial[1])}'` : 'script';
				add('MB001', 'error', parsed.failed.line,
					`the body of ${what} is never closed: a }, ) or closing quote is missing`,
					`the body that starts here is never closed, so the loader drops this definition and ` +
					"everything after it. Look in it for a missing '}', a missing ')' or a string with no closing quote.");
				reportNested(partial, parsed.failed.line);
			} else {
				const e = parsed.failed.errors[0];
				add('MB008', 'error', e.line, `syntax error: ${e.problem}`,
					'the loader stops reading here, so nothing from this line to the end of the file ' +
					'is loaded. Fix the line.');
				errorLines.add(e.line);
			}
			for (const e of parsed.failed.errors) errorLines.add(e.line);
		}
		for (const e of parsed.errors) {
			if (errorLines.has(e.line)) continue;
			errorLines.add(e.line);
			add('MB008', 'error', e.line, `syntax error in a block body: ${e.problem}`,
				'the loader only logs this to the console and loads the body wrong or empty. Fix the line.');
		}

		function reportNested(top, topLine) {
			const parked = (top[0] === 'script') && isParkedHat(top) ? scriptBody(top)[0] : null;
			walkCmds(top.slice(1).filter(isCmdList).flat(), (cmd, line) => {
				if (cmd === parked) return;
				if (NOT_IN_BODY.has(cmd[0])) {
					add('MB001', 'error', line,
						`'${cmd[0]}' inside the body of ${top[0] === 'to' ? `function '${str(top[1])}'` : 'a script'}` +
						` (line ${topLine}): a }, ) or closing quote above is missing`,
						`a '}', ')' or closing quote is missing somewhere above, so this ${cmd[0]} is read as a block ` +
						`in the body that starts on line ${topLine} and is never defined.`);
				}
			}, lineOf, topLine);
		}

		// MB001: declarations read as commands inside a body.
		for (const cmd of parsed.cmds) {
			if (Array.isArray(cmd) && ((cmd[0] === 'to') || (cmd[0] === 'script'))) {
				reportNested(cmd, lineOf.get(cmd));
			}
		}

		// MB009: top-level commands the loader ignores. A run of them with no
		// known command between is one finding: it is usually one escaped string.
		let run = null;
		const endRun = () => {
			if (!run) return;
			const span = (run.last > run.first) ? ` (lines ${run.first}-${run.last}, ${run.count} lines)` : '';
			if (run.word.startsWith('\uFEFF')) {
				add('MB009', 'warning', run.first,
					`a byte order mark (U+FEFF) before '${run.word.slice(1)}'${span}`,
					'the loader reads the byte order mark as part of the first word, so it ignores this ' +
					'line. Save the file as UTF-8 without a byte order mark.');
				run = null;
				return;
			}
			add('MB009', 'warning', run.first,
				`'${run.word}' is not a keyword the loader knows${span}`,
				'the loader ignores this line. If it is text, it has escaped from a string: ' +
				'check the quotes above it.');
			run = null;
		};
		parsed.cmds.forEach((cmd, i) => {
			if (!Array.isArray(cmd)) {
				endRun();
				add('MB009', 'warning', topLineOf(i),
					`a bare value (${JSON.stringify(cmd)}) at the top level`,
					'the loader ignores it. Remove it, or check for a stray quote or brace above.');
				return;
			}
			if ((cmd[0] === 'projectName') && (i !== 0 || !isProject)) {
				endRun();
				add('MB009', 'warning', lineOf.get(cmd), "'projectName' is not the first line of a project file",
					"'projectName' is only read as the first line of a project file; elsewhere it is ignored.");
				return;
			}
			if (TOP_KEYWORDS.has(cmd[0])) { endRun(); return; }
			const line = lineOf.get(cmd);
			if (run) { run.last = line; run.count++; return; }
			run = { first: line, last: line, count: 1, word: String(cmd[0]).split(/[\r\n]/)[0].slice(0, 40) };
		});
		endRun();
		function topLineOf(i) {
			// a bare value has no array to key; use the string table or the next command
			for (let j = i + 1; j < parsed.cmds.length; j++) {
				if (Array.isArray(parsed.cmds[j])) return lineOf.get(parsed.cmds[j]);
			}
			return 1;
		}

		// MB007: strings that swallowed declarations.
		for (const s of parsed.strings) {
			const hit = swallowedDeclaration(s, parsed);
			if (hit) {
				add('MB007', 'error', hit.line,
					`a string from line ${s.line} swallows this '${hit.keyword}' declaration`,
					`a quoted string that starts on line ${s.line} runs on over a '${hit.keyword}' ` +
					'declaration, so the loader reads that declaration as text and skips it. A quote ' +
					`is unbalanced near line ${s.line}: inside a string write a quote as two quotes ('').`);
			}
		}

		const libraryFile = !isProject;
		const projectMods = mods;
		for (const mod of mods) {
			if (!isProject && mod.isMain && mod.cmds.every((c) => !Array.isArray(c) || !['to', 'spec', 'script'].includes(c[0]))) continue;
			lintModule(mod);
		}

		function lintModule(mod) {
			curModule = mod.isMain ? '' : mod.name;
			const isLibraryCode = libraryFile || !mod.isMain;
			// what this module can see: in a project, every module (the compiler's
			// allVariableNames and choicesFor); in a library, itself and what it depends on
			let visible;
			if (isProject) visible = projectMods;
			else visible = [mod, ...dependencyClosure(index, mod)];
			const globals = new Set();
			const menus = new Set();
			const definedFns = new Set();
			for (const m of visible) {
				for (const v of m.vars.keys()) globals.add(v);
				for (const c of m.choices) menus.add(c.name);
				for (const f of m.funcs) definedFns.add(f.name);
			}

			for (const u of mod.unnamed) {
				add('MB008', 'error', u.line, `a '${u.keyword}' line with no name`,
					`the loader cannot define a ${u.keyword === 'to' ? 'function' : 'block'} without a name. ` +
					'Add the name, or remove the line.');
			}

			// MB004: duplicates within one module.
			dupes(mod.funcs, (f) => f.name, (f, first) => add('MB004', 'error', f.line,
				`function '${f.name}' is defined twice (first on line ${first.line})`,
				'the loader keeps only the last one. Delete or rename one of them.'));
			dupes(mod.specs, (s) => s.op, (s, first) => add('MB004', 'warning', s.line,
				`a second spec for '${s.op}' (first on line ${first.line})`,
				'the loader keeps only the last one, so the palette shows one block. ' +
				'Delete the one you do not want.'));
			dupes(mod.choices, (c) => c.name, (c, first) => add('MB004', 'warning', c.line,
				`menu '${c.name}' is declared twice (first on line ${first.line})`,
				"the loader keeps only the last 'choices' list. Merge them into one line."));

			const fnByName = new Map(mod.funcs.map((f) => [f.name, f]));
			const specByOp = new Map(mod.specs.map((s) => [s.op, s]));

			// MB002 / MB012 / MB006 per spec
			for (const s of mod.specs) {
				const isPrim = s.op.startsWith('[') || primitives.has(s.op);
				if (/^obsolete\b/.test(s.specString)) continue; // kept so old projects still load
				// after a parse failure the definition may be in the part never read
				if (!isPrim && !definedFns.has(s.op) && !parsed.failed) {
					add('MB002', 'error', s.line, `spec for '${s.op}' but no 'to ${s.op}' defines it`,
						'the block does nothing (or fails) when run. Add the function or remove the spec.');
				}
				const f = fnByName.get(s.op);
				const slots = s.specString.split(/\s+/).filter((w) => w === '_').length;
				const variadic = /\.\.\.\s*$/.test(s.specString);
				if (f && !variadic && (slots > f.params.length)) {
					add('MB012', 'error', s.line,
						`'${s.op}' has ${slots} input slot(s) but takes only ${f.params.length} parameter(s)`,
						`the block '${s.specString}' has ${slots} input slot(s) but 'to ${s.op}' ` +
						`(line ${f.line}) takes only ${f.params.length} parameter(s), so what the user ` +
						'puts in the extra slot(s) is thrown away. Add the parameter(s) to the function.');
				} else if (f && !variadic && (slots < f.params.length) &&
					!usesArgCount(f) && f.params.slice(slots).some((p) => mentions(f.body, p))) {
					add('MB012', 'warning', s.line,
						`'${s.op}' has ${slots} input slot(s) but takes ${f.params.length} parameter(s)`,
						`the block '${s.specString}' has ${slots} input slot(s) but 'to ${s.op}' ` +
						`(line ${f.line}) takes ${f.params.length} parameter(s) and uses the extra ` +
						'one(s), which are always 0 from the block. Add slots, or check (pushArgCount).');
				}
				for (const t of s.slotTypes.split(/\s+/)) {
					const dot = t.indexOf('.');
					if (dot < 0) continue;
					const menu = t.slice(dot + 1);
					if (!menu || BUILTIN_MENUS.has(menu) || /^range:?\d+-\d+$/.test(menu)) continue;
					if (menu === 'nil') {
						add('MB006', 'warning', s.line, `slot type '${t}' names no menu ('nil')`,
							'the slot shows an arrow that opens nothing. ' +
							"Use a plain slot type such as 'str' or 'num', or name a choices menu.");
					} else if (!menus.has(menu) && !parsed.failed) { // the choices may be in the part never read
						add('MB006', 'error', s.line, `menu '${menu}' in slot type '${t}' is never declared`,
							`slot type '${t}' names menu '${menu}', but no 'choices ${menu}' line exists ` +
							'in this file or the libraries it depends on, so the menu opens empty. ' +
							`Add 'choices ${menu} ...' or fix the name.`);
					}
				}
			}

			// MB003: a function with no spec.
			for (const f of mod.funcs) {
				if (specByOp.has(f.name)) continue;
				if (isProject && mod.isMain) continue; // a project's own functions are made in the IDE
				if (f.name.startsWith('_')) continue; // a leading '_' marks a private helper
				if (calledIn(mod, f.name)) continue; // a helper other functions call
				add('MB003', 'warning', f.line, `function '${f.name}' has no spec`,
					'it shows no block in the palette. If it is ' +
					"a private helper, start its name with '_'; otherwise add a spec line for it.");
			}

			// MB005 / MB010 per function and script
			const units = mod.funcs.map((f) => ({ what: `function '${f.name}'`, kind: 'function', params: f.params, body: f.body, line: f.line }))
				.concat(mod.scripts.map((s) => ({ what: 'a script', kind: 'script', params: [], body: s.body, line: s.line })));
			for (const u of units) {
				if (!u.body) continue;
				const refs = new Map(); // name -> {line, set, incremented, read, assigned}
				const locals = new Set();
				walkCmds(u.body, (cmd, line) => {
					const sel = cmd[0];
					if (DYNAMIC_CALLS.has(sel) && isLibraryCode && !isQuoted(cmd[1])) {
						add('MB010', 'info', line, `${sel} with a computed name`,
							'in library code the IDE can then no longer ' +
							'tell which functions are unused, so it sends every one to the board. ' +
							'Use a fixed quoted name if you can.');
					}
					if (sel === 'v') {
						if (typeof cmd[1] === 'string') note(unquote(cmd[1]), line, 'read');
						return;
					}
					if (sel === 'to') return; // a function's name and parameters are not variables
					cmd.slice(1).forEach((arg, i) => {
						if (typeof arg !== 'string') return;
						if (i === 0 && ['=', '+=', 'local', 'for'].includes(sel)) {
							const name = unquote(arg);
							if (sel === 'local' || sel === 'for') locals.add(name);
							else note(name, line, (sel === '=') ? 'set' : 'incremented');
							return;
						}
						if (isQuoted(arg)) return;
						if ((sel === 'if') && (arg === 'else')) return;
						note(arg, line, 'read');
					});
				}, lineOf, u.line);
				function note(name, line, how) {
					const r = refs.get(name) || { line, set: false, incremented: false, read: false };
					r[how] = true;
					r.assigned = r.set || r.incremented;
					refs.set(name, r);
				}
				u.undeclared = [...refs].filter(([name]) =>
					!(u.params.includes(name) || locals.has(name) || globals.has(name)));
			}
			// A name some unit reads without setting it is expected to hold state.
			const readOnlyIn = new Set();
			for (const u of units) for (const [name, r] of (u.undeclared || [])) if (r.read && !r.assigned) readOnlyIn.add(name);
			const lowerGlobals = new Map([...globals].map((g) => [g.toLowerCase(), g]));
			for (const u of units) {
				for (const [name, r] of (u.undeclared || [])) {
					const near = lowerGlobals.get(name.toLowerCase());
					const hint = near ? ` The declared global '${near}' differs only in case; names are case-sensitive.` : '';
					const caseNote = near ? `; '${near}' differs only in case` : '';
					// a leading '_' marks a library's own global, as in Rhythm's '_rhy_beat_duration'
					const owner = (near || !name.startsWith('_') || isProject) ? null : globalOwner(index, name, mod);
					if (owner && r.read && !r.assigned) {
						add('MB005', 'warning', r.line,
							`'${name}' is a global of ${owner}, which this library does not depend on`,
							`'${name}' in ${u.what} is a global of ${owner}, so it is only shared when ${owner} is loaded too; otherwise it ` +
							`reads as 0. Add ${owner} to 'depends' if it is required.`);
					} else if (owner) {
						// set here too: a local unless the owner happens to be loaded
						add('MB005', 'warning', r.line, `'${name}' is set but not declared; it is a global of ${owner}`,
							`'${name}' in ${u.what} is set but not declared, so it compiles as a local that starts at 0 ` +
							`on every call. It is a global of ${owner}, which this library does not depend on, so ` +
							`it keeps its value only when ${owner} is loaded too, and then shares it. Add it to 'variables' ` +
							`to keep its value (it is still the same global as in ${owner} when both are loaded), or add ` +
							`${owner} to 'depends'.`);
					} else if (r.read && !r.assigned) {
						add('MB005', 'error', r.line, `'${name}' is undeclared${caseNote}`,
							`'${name}' in ${u.what} is not a parameter, a local or a declared global, and ` +
							'nothing here sets it, so it always reads as 0.' + (hint ||
							" Declare it in a 'variables' line, fix the spelling, or quote it if you meant the text."));
					} else if (r.incremented && !r.set) {
						add('MB005', 'warning', r.line, `'${name}' is only updated with +=, so it starts at 0 on every call${caseNote}`,
							`'${name}' in ${u.what} is only updated with '+=' and never set or declared, so it compiles ` +
							'as a local that starts at 0 on every call. Declare it if it should keep its value.' + hint);
					} else if (near || readOnlyIn.has(name) || name.startsWith('_')) {
						add('MB005', 'warning', r.line, `'${name}' is set but not declared${caseNote}`,
							`'${name}' in ${u.what} is set but not declared, so it compiles as a local ` +
							'that starts at 0 on every call and is not kept or shared.' +
							(hint || " Add it to 'variables' to keep it, or declare it with 'local'."));
					} else {
						add('MB013', 'warning', r.line, `'${name}' is set but has no 'local' block in this ${u.kind}`,
							`'${name}' in ${u.what} is set but is not a parameter, a global or a 'local', so it compiles as a local ` +
							'that starts at 0 on every call. That works, but a misspelt global looks the same. ' +
							`Add a 'local' block for it anywhere in the ${u.kind}, or add it to 'variables' if it should keep its value.`);
					}
				}
			}

			// MB011: depends naming no library.
			for (const d of mod.deps) {
				if (isProject && projectMods.some((m) => m.name === d.name.replace(/^_/, '').split('/').pop())) continue;
				const r = resolveDependency(index, d.name);
				if (r.remote || r.entry) continue;
				if (r.implementer) {
					add('MB011', 'warning', d.line, `'depends ${d.name}' names no library file`,
						`only '${r.implementer.path}' implements it, and the IDE does not load that for you. ` +
						'Depend on that file by name.');
				} else {
					add('MB011', 'error', d.line, `'depends ${d.name}' matches no library`,
						'nothing in Libraries/ matches, so the IDE silently loads nothing for it. ' +
						'Use the library\'s file name (with its folder if needed).');
				}
			}
		}

		function dupes(list, key, report) {
			const seen = new Map();
			for (const x of list) {
				const k = key(x);
				if (seen.has(k)) report(x, seen.get(k));
				else seen.set(k, x);
			}
		}

		findings.sort((a, b) => (a.line - b.line) || a.rule.localeCompare(b.rule));
		return findings;
	}

	function mentions(body, name) {
		let found = false;
		const look = (a) => {
			if (found || !Array.isArray(a)) return;
			for (const x of a) {
				if ((typeof x === 'string') && (unquote(x) === name)) { found = true; return; }
				look(x);
			}
		};
		look(body);
		return found;
	}

	function usesArgCount(f) { return mentions(f.body, 'pushArgCount'); }

	function calledIn(mod, name) {
		// The name appears as a call or a quoted string anywhere in the module's code.
		return mod.funcs.some((f) => f.name !== name && mentions(f.body, name)) ||
			mod.scripts.some((s) => mentions(s.body, name));
	}

	// ***** MB007 *****

	function stringLines(s) {
		// [{line, text}] for each line of a string token after its first.
		const parts = s.text.split(/\r\n|\n\r|\r|\n/);
		return parts.slice(1).map((text, i) => ({ line: s.line + i + 1, text }));
	}

	function swallowedDeclaration(s, parsed) {
		// A line of the string starts with a declaration keyword and either has a whole
		// declaration's shape or is the string's last line, where a quote on the declaration
		// line ended the string. Strings in bodies are skipped: comments there hold prose.
		const top = parsed.cmds[s.top];
		if (s.closedAtEnd) return null; // a string closed at the end of a line is taken as meant
		if ((s.depth > 0) || (Array.isArray(top) && ['to', 'script'].includes(top[0]))) return null;
		const lines = stringLines(s);
		for (let i = 0; i < lines.length; i++) {
			const l = lines[i];
			const m = /^[ \t]*([A-Za-z]+)(\s|$)/.exec(l.text);
			if (!m || !MB007_KEYWORDS.includes(m[1])) continue;
			const kw = m[1];
			if (DECL_SHAPES[kw].test(l.text) || (i === lines.length - 1)) return { line: l.line, keyword: kw };
		}
		return null;
	}

	const api = { RULES, lint, libraryIndex };
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
	else root.MBLint = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
