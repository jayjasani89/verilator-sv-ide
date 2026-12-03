# Verilator SystemVerilog IDE

A VS Code extension for SystemVerilog/UVM. It gives a full IDE editing experience driven by Verilator:

- **Live compile errors and lint.** `verilator --lint-only -Wall` runs on save and 1.5 s after you stop typing. Unsaved edits are checked through a shadow copy, so your files are never touched. Results go to the Problems panel, with clickable warning codes and the "included from" chain.
- **Cmd-click / Ctrl-click navigation.** Jumps work for:
  - variables, handles and members through chains such as `cfg.vif.clk` and `agents[i].cfg`
  - inherited members, including through parameterised UVM bases (`req.convert2string()` resolves `REQ` to `my_item`)
  - class types (opens the class file), `T::type_id::create`, `super.`/`this.`
  - task/function calls (extern methods open the out-of-class body first)
  - packages and imports, macros (`` `uvm_info ``), `` `include "file" `` paths, and named port connections.
- **Back / forward** through your jumps with VS Code's own history (Mac: `Ctrl+-` / `Ctrl+Shift+-`; Windows/Linux: `Alt+←` / `Alt+→`).
- **Find all references** (`Shift+F12`), **hover**, **Outline**/breadcrumbs, **Go to Symbol in Workspace** (`Cmd/Ctrl+T`), and **Show Type Hierarchy** (inheritance chain and subclasses).
- **Verilator SV IDE activity-bar container** with two panes:
  - **SV Class Members** shows the class under the cursor: `extends`, parameters, UVM macros, typedefs, properties, constraints, covergroups, functions and tasks. The eye button adds inherited members, marked with the class they come from.
  - **UVM Environment Hierarchy** shows the component instance tree below the selected class, for example `uvm_test_top → env → agt → drv/mon/sqr`. It is built from `type_id::create("name", this)` / `new("name", this)` calls in the class and its base classes, and it applies factory type/instance overrides. It marks loop-created arrays (`agents[*] "agt_%0d"`), conditional creation and handles that are never created. **Top** picks the test from `run_test("...")` / `+UVM_TESTNAME`, and **Pin** keeps the root while you browse. Right-click a node for *Go to Class Definition* / *Show Members* / *Go to Creation*.

## Requirements

Linting needs **Verilator 5** (tested with 5.052), installed separately: see the [Verilator install guide](https://verilator.org/guide/latest/install.html). The extension runs `verilator` from your `PATH`; if it lives elsewhere, set `verilatorLint.path` to the executable.

Without Verilator, navigation, hover, references, SV Class Members and the UVM Environment Hierarchy still work, because they use the extension's own parser. Linting is switched off: the status bar shows a red **Verilator** item (click it to set the path) and a one-time notification explains why. Linting resumes when `verilatorLint.path` changes or when you run **Verilator: Lint Project Now**.

## Project setup (`.vlint/default.build`)

Run **Verilator: Create default.build**, or create the file yourself. It holds plain Verilator arguments, with `#` or `//` comments and `${ENV}` variables:

```
+incdir+${UVM_HOME}/src
+define+UVM_NO_DPI
-f sim/files.f          # -f paths: relative to the workspace root; -F: relative to the filelist
--top-module tb_top
--timing
-Wno-DECLFILENAME
+UVM_TESTNAME=my_test   # used by the hierarchy "Top" button only
```

The same file feeds the indexer. Every source file, every file in the include dirs and every `.sv/.svh/.v/.vh` file in the workspace is indexed, so a UVM library listed in the filelist is picked up automatically. Build-only options (`--cc`, `--exe`, `-o`, C++ files) are dropped from lint runs.

Without a build file, the open `.sv`/`.v` file is linted on its own.

## Settings

| Setting | Default | |
|---|---|---|
| `verilatorLint.path` | `verilator` | executable |
| `verilatorLint.buildFile` | `.vlint/default.build` | build configuration |
| `verilatorLint.filelist` | | fallback `.f` file when there is no build file |
| `verilatorLint.extraArgs` | `["-Wall"]` | added to every run |
| `verilatorLint.onType` / `debounceMs` | `true` / `1500` | lint while typing |
| `verilatorLint.waivers` | `[]` | warning codes passed as `-Wno-<CODE>` |
| `verilatorLint.index.*` | | extensions, excluded dirs, max files |

Quick fixes on a Verilator warning either wrap the line in `/* verilator lint_off CODE */ … lint_on`, or add the code to `verilatorLint.waivers`.

## Development

```bash
npm install
npm run build        # bundles dist/client.js + dist/server.js and copies the tree-sitter WASM files
npm test             # unit tests + end-to-end LSP test (needs verilator on PATH)
npm run package      # produces verilator-sv-ide-<version>.vsix
```

Press **F5** in VS Code to open an Extension Development Host on `test/fixtures/uvm_mini`, a small UVM testbench with a stub `uvm_pkg`.

### How it works

- `src/server/lint`: runs Verilator with `--diagnostics-sarif`. Verilator 5.x writes slightly invalid SARIF, which is repaired before parsing. Only one run is active at a time; a newer request kills the older one.
- `src/server/index`: `web-tree-sitter` with the `tree-sitter-systemverilog` grammar, an error-tolerant parser. The symbol extractor builds a scope tree. The resolver handles lexical scopes, imports, `extends` chains with class-parameter substitution, and typedefs. The UVM elaborator builds the component tree statically.
- `src/client`: the language client, status bar and the two tree views.

Limitations: there is no preprocessor. Macros are not expanded, and code under `` `ifdef `` is indexed whichever branch is active. The component tree is built statically, so names computed at runtime and components created through `create_component_by_name` are shown only approximately.

## License

Copyright (C) 2026 jayjasani89

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the `LICENSE` file for the full text.

Verilator is a separate program, installed by the user and not bundled with this extension. It is licensed under LGPL-3.0-only OR Artistic-2.0.
