export type TomlValue =
  | string
  | number
  | boolean
  | TomlValue[]
  | TomlTable;

export type TomlTable = { [key: string]: TomlValue };

export type TomlParseResult =
  | { ok: true; value: TomlTable }
  | { ok: false; error: string };

const TABLE_SYMBOL = Symbol("tomlTable");

interface InternalTable extends TomlTable {
  [TABLE_SYMBOL]: true;
}

function createTable(): InternalTable {
  const table = Object.create(null) as InternalTable;
  table[TABLE_SYMBOL] = true;
  return table;
}

export function isTomlTable(value: unknown): value is TomlTable {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Partial<InternalTable>)[TABLE_SYMBOL] === true
  );
}

function isBareKeyChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x5f || // _
    code === 0x2d // -
  );
}

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

class TomlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TomlParseError";
  }
}

class TomlParser {
  private readonly src: string;
  private pos: number;
  private readonly root: InternalTable = createTable();
  private readonly explicitTables = new Set<InternalTable>();
  private readonly closedTables = new Set<InternalTable>();
  private readonly arrayTables = new WeakSet<TomlValue[]>();
  private currentTable: InternalTable;

  constructor(input: string) {
    this.src = input.startsWith("\uFEFF") ? input.slice(1) : input;
    this.pos = 0;
    this.currentTable = this.root;
  }

  parse(): TomlTable {
    while (this.pos < this.src.length) {
      this.skipWsAndCommentsAndNewlines();
      if (this.pos >= this.src.length) {
        break;
      }

      const ch = this.src[this.pos]!;
      if (ch === "[") {
        this.parseTableHeader();
      } else {
        this.parseKeyValue(this.currentTable, false);
      }

      this.skipWs();
      if (this.pos < this.src.length) {
        const next = this.src[this.pos]!;
        if (next === "#") {
          this.skipComment();
        } else if (next === "\n" || next === "\r") {
          this.consumeNewline();
        } else {
          throw new TomlParseError(
            `Unexpected character "${next}" at offset ${this.pos}`,
          );
        }
      }
    }

    return this.root;
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private skipWs(): void {
    while (this.pos < this.src.length && isWs(this.src[this.pos]!)) {
      this.pos += 1;
    }
  }

  private skipComment(): void {
    if (this.peek() !== "#") {
      return;
    }
    this.pos += 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === "\n" || ch === "\r") {
        break;
      }
      this.pos += 1;
    }
  }

  private consumeNewline(): boolean {
    if (this.peek() === "\r" && this.peek(1) === "\n") {
      this.pos += 2;
      return true;
    }
    if (this.peek() === "\n") {
      this.pos += 1;
      return true;
    }
    if (this.peek() === "\r") {
      throw new TomlParseError(`Bare CR not allowed at offset ${this.pos}`);
    }
    return false;
  }

  private skipWsAndCommentsAndNewlines(): void {
    while (this.pos < this.src.length) {
      this.skipWs();
      const ch = this.peek();
      if (ch === "#") {
        this.skipComment();
      } else if (ch === "\n" || ch === "\r") {
        this.consumeNewline();
      } else {
        break;
      }
    }
  }

  private parseTableHeader(): void {
    this.pos += 1; // consume first '['
    const isArrayTable = this.peek() === "[";
    if (isArrayTable) {
      this.pos += 1;
    }

    this.skipWs();
    const keyPath = this.parseKeyPath();
    this.skipWs();

    if (isArrayTable) {
      if (this.peek() !== "]" || this.peek(1) !== "]") {
        throw new TomlParseError(
          `Expected "]]" closing array-of-tables header at offset ${this.pos}`,
        );
      }
      this.pos += 2;
      this.currentTable = this.resolveArrayTableHeader(keyPath);
    } else {
      if (this.peek() !== "]") {
        throw new TomlParseError(
          `Expected "]" closing table header at offset ${this.pos}`,
        );
      }
      this.pos += 1;
      this.currentTable = this.resolveStandardTableHeader(keyPath);
    }
  }

  private resolveStandardTableHeader(keyPath: readonly string[]): InternalTable {
    let container = this.root;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const seg = keyPath[i]!;
      if (!Object.hasOwn(container, seg)) {
        const next = createTable();
        container[seg] = next;
        container = next;
      } else {
        const existing = container[seg]!;
        if (Array.isArray(existing) && this.arrayTables.has(existing)) {
          const last = existing[existing.length - 1];
          if (!isTomlTable(last)) {
            throw new TomlParseError(`Invalid array-of-tables entry for "${seg}"`);
          }
          container = last as InternalTable;
        } else if (isTomlTable(existing)) {
          if (this.closedTables.has(existing as InternalTable)) {
            throw new TomlParseError(`Cannot reopen inline table "${seg}"`);
          }
          container = existing as InternalTable;
        } else {
          throw new TomlParseError(`Cannot redefine non-table key "${seg}" as table`);
        }
      }
    }

    const leaf = keyPath[keyPath.length - 1]!;
    if (!Object.hasOwn(container, leaf)) {
      const table = createTable();
      container[leaf] = table;
      this.explicitTables.add(table);
      return table;
    }

    const existing = container[leaf]!;
    if (!isTomlTable(existing)) {
      throw new TomlParseError(`Cannot redefine key "${leaf}" as table`);
    }
    const existingTable = existing as InternalTable;
    if (
      this.explicitTables.has(existingTable) ||
      this.closedTables.has(existingTable)
    ) {
      throw new TomlParseError(`Duplicate table header for "${keyPath.join(".")}"`);
    }
    this.explicitTables.add(existingTable);
    return existingTable;
  }

  private resolveArrayTableHeader(keyPath: readonly string[]): InternalTable {
    let container = this.root;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const seg = keyPath[i]!;
      if (!Object.hasOwn(container, seg)) {
        const next = createTable();
        container[seg] = next;
        container = next;
      } else {
        const existing = container[seg]!;
        if (Array.isArray(existing) && this.arrayTables.has(existing)) {
          const last = existing[existing.length - 1];
          if (!isTomlTable(last)) {
            throw new TomlParseError(`Invalid array-of-tables entry for "${seg}"`);
          }
          container = last as InternalTable;
        } else if (isTomlTable(existing)) {
          if (this.closedTables.has(existing as InternalTable)) {
            throw new TomlParseError(`Cannot extend inline table "${seg}"`);
          }
          container = existing as InternalTable;
        } else {
          throw new TomlParseError(`Cannot redefine non-table key "${seg}"`);
        }
      }
    }

    const leaf = keyPath[keyPath.length - 1]!;
    let arr: TomlValue[];
    if (!Object.hasOwn(container, leaf)) {
      arr = [];
      this.arrayTables.add(arr);
      container[leaf] = arr;
    } else {
      const existing = container[leaf]!;
      if (!Array.isArray(existing) || !this.arrayTables.has(existing)) {
        throw new TomlParseError(`Cannot redefine key "${leaf}" as array of tables`);
      }
      arr = existing;
    }

    const element = createTable();
    arr.push(element);
    return element;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    parts.push(this.parseSimpleKey());
    while (true) {
      this.skipWs();
      if (this.peek() !== ".") {
        break;
      }
      this.pos += 1;
      this.skipWs();
      parts.push(this.parseSimpleKey());
    }
    return parts;
  }

  private parseSimpleKey(): string {
    const ch = this.peek();
    if (ch === '"') {
      if (this.src.startsWith('"""', this.pos)) {
        throw new TomlParseError(`Multi-line string is not allowed as key at offset ${this.pos}`);
      }
      return this.parseBasicString();
    }
    if (ch === "'") {
      if (this.src.startsWith("'''", this.pos)) {
        throw new TomlParseError(`Multi-line string is not allowed as key at offset ${this.pos}`);
      }
      return this.parseLiteralString();
    }
    const start = this.pos;
    while (this.pos < this.src.length && isBareKeyChar(this.src[this.pos]!)) {
      this.pos += 1;
    }
    if (this.pos === start) {
      throw new TomlParseError(`Expected key at offset ${this.pos}`);
    }
    return this.src.slice(start, this.pos);
  }

  private parseKeyValue(target: InternalTable, insideInlineTable: boolean): void {
    const keyPath = this.parseKeyPath();
    this.skipWs();
    if (this.peek() !== "=") {
      throw new TomlParseError(`Expected "=" after key at offset ${this.pos}`);
    }
    this.pos += 1;
    this.skipWs();
    const value = this.parseValue();

    let container = target;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const seg = keyPath[i]!;
      if (!Object.hasOwn(container, seg)) {
        const next = createTable();
        container[seg] = next;
        if (insideInlineTable) {
          this.closedTables.add(next);
        }
        container = next;
      } else {
        const existing = container[seg]!;
        if (!isTomlTable(existing)) {
          throw new TomlParseError(`Cannot traverse through non-table key "${seg}"`);
        }
        const existingTable = existing as InternalTable;
        if (this.closedTables.has(existingTable) && !insideInlineTable) {
          throw new TomlParseError(`Cannot mutate inline table "${seg}"`);
        }
        container = existingTable;
      }
    }

    const leaf = keyPath[keyPath.length - 1]!;
    if (Object.hasOwn(container, leaf)) {
      throw new TomlParseError(`Duplicate key "${keyPath.join(".")}"`);
    }
    container[leaf] = value;
  }

  private parseValue(): TomlValue {
    const ch = this.peek();
    if (ch === "") {
      throw new TomlParseError(`Unexpected end of input while parsing value`);
    }
    if (this.src.startsWith('"""', this.pos)) {
      return this.parseMultilineBasicString();
    }
    if (ch === '"') {
      return this.parseBasicString();
    }
    if (this.src.startsWith("'''", this.pos)) {
      return this.parseMultilineLiteralString();
    }
    if (ch === "'") {
      return this.parseLiteralString();
    }
    if (ch === "[") {
      return this.parseArray();
    }
    if (ch === "{") {
      return this.parseInlineTable();
    }
    return this.parsePrimitive();
  }

  private parseBasicString(): string {
    this.pos += 1; // opening '"'
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === '"') {
        this.pos += 1;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        throw new TomlParseError(`Unclosed basic string at offset ${this.pos}`);
      }
      if (ch === "\\") {
        this.pos += 1;
        out += this.parseEscapeSequence();
        continue;
      }
      out += ch;
      this.pos += 1;
    }
    throw new TomlParseError("Unclosed basic string at end of input");
  }

  private parseMultilineBasicString(): string {
    this.pos += 3; // opening '"""'
    if (this.peek() === "\r" && this.peek(1) === "\n") {
      this.pos += 2;
    } else if (this.peek() === "\n") {
      this.pos += 1;
    }

    let out = "";
    while (this.pos < this.src.length) {
      if (this.src.startsWith('"""', this.pos)) {
        let quoteCount = 0;
        while (this.peek(quoteCount) === '"') {
          quoteCount += 1;
        }
        if (quoteCount <= 5) {
          const contentQuotes = quoteCount - 3;
          out += '"'.repeat(contentQuotes);
          this.pos += quoteCount;
          return out;
        }
        throw new TomlParseError(
          `Too many consecutive quotes in multiline basic string at offset ${this.pos}`,
        );
      }

      const ch = this.src[this.pos]!;
      if (ch === "\\") {
        this.pos += 1;
        // Line-ending backslash trims whitespace and newlines.
        let lookahead = this.pos;
        while (lookahead < this.src.length && isWs(this.src[lookahead]!)) {
          lookahead += 1;
        }
        if (
          this.src[lookahead] === "\n" ||
          (this.src[lookahead] === "\r" && this.src[lookahead + 1] === "\n")
        ) {
          this.pos = lookahead;
          while (this.pos < this.src.length) {
            const c = this.src[this.pos]!;
            if (isWs(c) || c === "\n" || c === "\r") {
              this.pos += 1;
            } else {
              break;
            }
          }
          continue;
        }
        out += this.parseEscapeSequence();
        continue;
      }

      out += ch;
      this.pos += 1;
    }

    throw new TomlParseError("Unclosed multiline basic string at end of input");
  }

  private parseEscapeSequence(): string {
    if (this.pos >= this.src.length) {
      throw new TomlParseError("Unexpected end of input in escape sequence");
    }
    const ch = this.src[this.pos]!;
    this.pos += 1;
    switch (ch) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
        return this.parseUnicodeEscape(4);
      case "U":
        return this.parseUnicodeEscape(8);
      default:
        throw new TomlParseError(`Invalid escape sequence "\\${ch}" at offset ${this.pos}`);
    }
  }

  private parseUnicodeEscape(digits: 4 | 8): string {
    const hex = this.src.slice(this.pos, this.pos + digits);
    if (hex.length !== digits || ![...hex].every(isHexDigit)) {
      throw new TomlParseError(
        `Invalid unicode escape "\\${digits === 4 ? "u" : "U"}${hex}" at offset ${this.pos}`,
      );
    }
    this.pos += digits;
    const codePoint = Number.parseInt(hex, 16);
    if (
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      throw new TomlParseError(`Invalid unicode scalar value ${hex}`);
    }
    return String.fromCodePoint(codePoint);
  }

  private parseLiteralString(): string {
    this.pos += 1; // opening "'"
    const start = this.pos;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === "'") {
        const value = this.src.slice(start, this.pos);
        this.pos += 1;
        return value;
      }
      if (ch === "\n" || ch === "\r") {
        throw new TomlParseError(`Unclosed literal string at offset ${this.pos}`);
      }
      this.pos += 1;
    }
    throw new TomlParseError("Unclosed literal string at end of input");
  }

  private parseMultilineLiteralString(): string {
    this.pos += 3; // opening "'''"
    if (this.peek() === "\r" && this.peek(1) === "\n") {
      this.pos += 2;
    } else if (this.peek() === "\n") {
      this.pos += 1;
    }

    let out = "";
    while (this.pos < this.src.length) {
      if (this.src.startsWith("'''", this.pos)) {
        let quoteCount = 0;
        while (this.peek(quoteCount) === "'") {
          quoteCount += 1;
        }
        if (quoteCount <= 5) {
          out += "'".repeat(quoteCount - 3);
          this.pos += quoteCount;
          return out;
        }
        throw new TomlParseError(
          `Too many consecutive quotes in multiline literal string at offset ${this.pos}`,
        );
      }
      out += this.src[this.pos]!;
      this.pos += 1;
    }
    throw new TomlParseError("Unclosed multiline literal string at end of input");
  }

  private parseArray(): TomlValue[] {
    this.pos += 1; // consume '['
    const items: TomlValue[] = [];
    while (true) {
      this.skipWsAndCommentsAndNewlines();
      if (this.pos >= this.src.length) {
        throw new TomlParseError("Unclosed array at end of input");
      }
      if (this.peek() === "]") {
        this.pos += 1;
        return items;
      }
      items.push(this.parseValue());
      this.skipWsAndCommentsAndNewlines();
      if (this.peek() === ",") {
        this.pos += 1;
        continue;
      }
      if (this.peek() === "]") {
        this.pos += 1;
        return items;
      }
      throw new TomlParseError(
        `Expected "," or "]" in array at offset ${this.pos}`,
      );
    }
  }

  private parseInlineTable(): InternalTable {
    this.pos += 1; // consume '{'
    const table = createTable();
    this.closedTables.add(table);

    this.skipWs();
    if (this.peek() === "}") {
      this.pos += 1;
      return table;
    }

    while (true) {
      this.skipWs();
      if (this.pos >= this.src.length) {
        throw new TomlParseError("Unclosed inline table at end of input");
      }
      if (this.peek() === "\n" || this.peek() === "\r") {
        throw new TomlParseError(
          `Newlines are not allowed inside inline tables at offset ${this.pos}`,
        );
      }
      this.parseKeyValue(table, true);
      this.skipWs();
      if (this.peek() === ",") {
        this.pos += 1;
        this.skipWs();
        if (this.peek() === "}") {
          throw new TomlParseError(
            `Trailing comma is not allowed in inline table at offset ${this.pos}`,
          );
        }
        continue;
      }
      if (this.peek() === "}") {
        this.pos += 1;
        return table;
      }
      throw new TomlParseError(
        `Expected "," or "}" in inline table at offset ${this.pos}`,
      );
    }
  }

  private parsePrimitive(): string | number | boolean {
    const start = this.pos;
    // Handle RFC 3339 date-time with a space separator (e.g. "2026-01-01 12:00:00Z").
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (
        ch === "\n" ||
        ch === "\r" ||
        ch === "#" ||
        ch === "," ||
        ch === "]" ||
        ch === "}"
      ) {
        break;
      }
      if (isWs(ch)) {
        const soFar = this.src.slice(start, this.pos);
        if (
          /^\d{4}-\d{2}-\d{2}$/u.test(soFar) &&
          /^\d{2}:\d{2}:\d{2}/u.test(this.src.slice(this.pos + 1))
        ) {
          this.pos += 1;
          continue;
        }
        break;
      }
      this.pos += 1;
    }

    const token = this.src.slice(start, this.pos);
    if (token.length === 0) {
      throw new TomlParseError(`Expected value at offset ${start}`);
    }

    if (token === "true") {
      return true;
    }
    if (token === "false") {
      return false;
    }
    if (token === "inf" || token === "+inf") {
      return Number.POSITIVE_INFINITY;
    }
    if (token === "-inf") {
      return Number.NEGATIVE_INFINITY;
    }
    if (token === "nan" || token === "+nan" || token === "-nan") {
      return Number.NaN;
    }

    // Hex / Octal / Binary integers
    if (/^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/u.test(token)) {
      return Number.parseInt(token.slice(2).replace(/_/gu, ""), 16);
    }
    if (/^0o[0-7](?:_?[0-7])*$/u.test(token)) {
      return Number.parseInt(token.slice(2).replace(/_/gu, ""), 8);
    }
    if (/^0b[01](?:_?[01])*$/u.test(token)) {
      return Number.parseInt(token.slice(2).replace(/_/gu, ""), 2);
    }

    // Decimal integer
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/u.test(token)) {
      return Number(token.replace(/_/gu, ""));
    }

    // Float
    if (
      /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/u.test(
        token,
      )
    ) {
      return Number(token.replace(/_/gu, ""));
    }

    // RFC 3339 date / time / date-time (represented as raw string if valid)
    if (
      /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/u.test(
        token,
      ) ||
      /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(token)
    ) {
      return token;
    }

    throw new TomlParseError(`Invalid TOML value "${token}" at offset ${start}`);
  }
}

/**
 * Parse a TOML v1.0 document fail-closed. Returns `{ ok: false, error }` on any
 * syntax violation or invalid structure.
 */
export function parseToml(content: string): TomlParseResult {
  try {
    const parser = new TomlParser(content);
    return { ok: true, value: parser.parse() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
