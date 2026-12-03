import { Parser, Language, Tree } from 'web-tree-sitter';

/** Wraps web-tree-sitter with the SystemVerilog grammar (error-tolerant CST parser). */
export class SvParser {
  private parser?: Parser;

  async init(runtimeWasm: string, grammarWasm: string): Promise<void> {
    await Parser.init({ locateFile: () => runtimeWasm });
    const lang = await Language.load(grammarWasm);
    this.parser = new Parser();
    this.parser.setLanguage(lang);
  }

  get ready(): boolean {
    return !!this.parser;
  }

  /** Parse a document. The caller must call tree.delete() when done (frees WASM memory). */
  parse(text: string): Tree | null {
    if (!this.parser) throw new Error('parser not initialised');
    return this.parser.parse(text);
  }
}
