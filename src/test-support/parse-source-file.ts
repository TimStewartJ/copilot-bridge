import type { SourceFile } from "typescript/ast";
import { API } from "typescript/sync";

let compiler: API | undefined;

/** Parses one file for an audit; the extension decides the syntax. One compiler serves them all. */
export function parseSourceFile(fileName: string, text: string): SourceFile {
  compiler ??= new API();
  // The compiler drops a byte-order mark, which would move every position by one.
  const parsed = compiler.createSourceFile(fileName, text.replace(/^\uFEFF/, " "));
  parsed.dispose();
  return parsed.sourceFile;
}
