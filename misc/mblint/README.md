# mblint

A linter for MicroBlocks library (`.ubl`) and project (`.ubp`) files. It finds faults the IDE loads
without a word: a missing `}` that drops half a library, a spec with no function behind it, a variable
that is always 0, a menu that opens empty. It reads files with the IDE's own parser, so it sees what the
IDE sees.

## Run it

Needs Node 18 or newer. Run it from a smallvm checkout (it reads `chromeApp/webapp/engine` and
`Libraries/` from the checkout it lives in).

    node misc/mblint/mblint.mjs Libraries/NeoPixel.ubl       # one library
    node misc/mblint/mblint.mjs Libraries                    # every library
    node misc/mblint/mblint.mjs -v Libraries/NeoPixel.ubl    # with the source line and an explanation
    node misc/mblint/mblint.mjs --strict Libraries Examples   # warnings fail too

Output, one line per finding:

    Libraries/NeoPixel.ubl:114: error MB005 '_np_hasWhite' is undeclared; '_np_haswhite' differs only in case

A summary goes to stderr. Projects embed copies of the shipped libraries, so one fault can show up in
dozens of files; it is printed once, at the library, with `(+22 copies)`. A project's own code is
never merged this way.

Useful options (`--help` has the full list):

- `--format concise|full|json`, `-v` for full, `-q` for no summary, `--statistics` for counts per rule
- `--level error|warning|info`: lowest severity shown (default warning, so info is hidden)
- `--select MB005,MB006` and `--ignore MB010`: comma lists; a prefix works (`MB00`)
- `--libraries <dir>`: where `depends` is resolved (default: Libraries/ of this checkout)
- `--explain MB005`: what a rule checks, why it matters, a bad and a good example
- `--list-rules`

## Rules

| Rule | Severity | What |
|---|---|---|
| MB000 | error | file could not be checked |
| MB001 | error | declaration inside a body, or a body never closed |
| MB002 | error | spec with no function |
| MB003 | warning | function with no spec |
| MB004 | error | duplicate definition |
| MB005 | error | undeclared variable |
| MB006 | error | menu that is not declared |
| MB007 | error | string swallowed a declaration |
| MB008 | error | syntax error |
| MB009 | warning | unknown top-level keyword |
| MB010 | info | computed broadcast or call name |
| MB011 | error | depends names no library |
| MB012 | error | spec and function disagree on inputs |
| MB013 | warning | local with no `local` block |

Some rules raise a finding at a lower severity when the case is milder; `--explain` says which.

## Exit codes

- 0: no shown error
- 1: at least one shown error (with `--strict`, a shown warning too)
- 2: a bad option, a file or folder that does not exist, or a `--libraries` folder with no .ubl files

A file that cannot be read or checked gives one MB000 finding, and the other files are still checked.
Filters (`--level`, `--select`, `--ignore`) apply to the exit code as well as the output.

## Tests

Run `test.mjs` in this folder with `node --test`. Each rule from MB001 on has a `fixtures/MBnnn-*.bad.ubl` that raises
it and a `.clean.ubl` twin that does not.
