const TABLE_SYMBOL = Symbol("tomlTable");
const DATETIME_SYMBOL = Symbol("tomlDateTime");

export interface TomlDateTime {
  readonly [DATETIME_SYMBOL]: true;
  readonly kind: "offset-datetime" | "local-datetime" | "local-date" | "local-time";
  readonly raw: string;
}

export type TomlValue =
  | string
  | number
  | bigint
  | boolean
  | TomlDateTime
  | TomlValue[]
  | TomlTable;

export type TomlTable = { [key: string]: TomlValue };

export type TomlParseResult =
  | { ok: true; value: TomlTable }
  | { ok: false; error: string };

type TableState =
  | "root"
  | "implicit-header"
  | "explicit-header"
  | "dotted-open"
  | "dotted-closed"
  | "inline";

interface InternalTable extends TomlTable {
  [TABLE_SYMBOL]: true;
}

function createTable(): InternalTable {
  const table = Object.create(null) as InternalTable;
  table[TABLE_SYMBOL] = true;
  return table;
}

function createDateTime(
  kind: TomlDateTime["kind"],
  raw: string,
): TomlDateTime {
  return Object.freeze({
    [DATETIME_SYMBOL]: true as const,
    kind,
    raw,
  });
}

export function isTomlTable(value: unknown): value is TomlTable {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Partial<InternalTable>)[TABLE_SYMBOL] === true
  );
}

export function isTomlDateTime(value: unknown): value is TomlDateTime {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Partial<TomlDateTime>)[DATETIME_SYMBOL] === true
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

function isDisallowedControlChar(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x08) ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    code === 0x7f
  );
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

function validateCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) {
    return false;
  }
  const maxDay = daysInMonth(year, month);
  return day >= 1 && day <= maxDay;
}

function validateClockTime(hour: number, minute: number, second: number): boolean {
  return (
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

function validateTzOffset(offset: string): boolean {
  if (offset === "Z" || offset === "z") {
    return true;
  }
  const match = /^[+-](\d{2}):(\d{2})$/u.exec(offset);
  if (!match) {
    return false;
  }
  const hours = Number.parseInt(match[1]!, 10);
  const minutes = Number.parseInt(match[2]!, 10);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

function parseDateTimeToken(token: string): TomlDateTime | null {
  const dateTimeMatch =
    /^(\d{4})-(\d{2})-(\d{2})(?:([Tt ])(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:\d{2})?)?$/u.exec(
      token,
    );
  if (dateTimeMatch) {
    const year = Number.parseInt(dateTimeMatch[1]!, 10);
    const month = Number.parseInt(dateTimeMatch[2]!, 10);
    const day = Number.parseInt(dateTimeMatch[3]!, 10);
    if (!validateCalendarDate(year, month, day)) {
      return null;
    }

    const sep = dateTimeMatch[4];
    if (sep === undefined) {
      return createDateTime("local-date", token);
    }

    const hour = Number.parseInt(dateTimeMatch[5]!, 10);
    const minute = Number.parseInt(dateTimeMatch[6]!, 10);
    const second = Number.parseInt(dateTimeMatch[7]!, 10);
    if (!validateClockTime(hour, minute, second)) {
      return null;
    }

    const offset = dateTimeMatch[9];
    if (offset !== undefined) {
      if (!validateTzOffset(offset)) {
        return null;
      }
      return createDateTime("offset-datetime", token);
    }

    return createDateTime("local-datetime", token);
  }

  const timeMatch = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/u.exec(token);
  if (timeMatch) {
    const hour = Number.parseInt(timeMatch[1]!, 10);
    const minute = Number.parseInt(timeMatch[2]!, 10);
    const second = Number.parseInt(timeMatch[3]!, 10);
    if (!validateClockTime(hour, minute, second)) {
      return null;
    }
    return createDateTime("local-time", token);
  }

  return null;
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
  private readonly tableStates = new WeakMap<InternalTable, TableState>();
  private readonly arrayTables = new WeakSet<TomlValue[]>();
  private currentTable: InternalTable;
  private currentBlockDottedTables: InternalTable[] = [];

  constructor(input: string) {
    this.src = input.startsWith("\uFEFF") ? input.slice(1) : input;
    this.pos = 0;
    this.currentTable = this.root;
    this.tableStates.set(this.root, "root");
  }

  private getState(table: InternalTable): TableState {
    return this.tableStates.get(table) ?? "implicit-header";
  }

  private setState(table: InternalTable, state: TableState): void {
    this.tableStates.set(table, state);
  }

  private closeDottedScope(tables: InternalTable[], targetState: "dotted-closed" | "inline"): void {
    for (const table of tables) {
      if (this.getState(table) === "dotted-open") {
        this.setState(table, targetState);
      }
    }
    tables.length = 0;
  }

  parse(): TomlTable {
    this.validateUnicodeScalarValues();
    while (this.pos < this.src.length) {
      this.skipWsAndCommentsAndNewlines();
      if (this.pos >= this.src.length) {
        break;
      }

      const ch = this.src[this.pos]!;
      if (ch === "[") {
        this.closeDottedScope(this.currentBlockDottedTables, "dotted-closed");
        this.parseTableHeader();
      } else {
        this.parseKeyValue(this.currentTable, this.currentBlockDottedTables, false);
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

    this.closeDottedScope(this.currentBlockDottedTables, "dotted-closed");
    return this.root;
  }

  private validateUnicodeScalarValues(): void {
    for (let i = 0; i < this.src.length; i += 1) {
      const code = this.src.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < this.src.length ? this.src.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
        throw new TomlParseError(
          `Unpaired high surrogate U+${code.toString(16).toUpperCase()} at offset ${i}`,
        );
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        throw new TomlParseError(
          `Unpaired low surrogate U+${code.toString(16).toUpperCase()} at offset ${i}`,
        );
      }
    }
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
      if (ch === "\n") {
        break;
      }
      if (ch === "\r") {
        if (this.peek(1) === "\n") {
          break;
        }
        throw new TomlParseError(`Bare CR not allowed in comment at offset ${this.pos}`);
      }
      const code = ch.charCodeAt(0);
      if (isDisallowedControlChar(code)) {
        throw new TomlParseError(
          `Disallowed control character U+${code.toString(16).padStart(4, "0")} in comment at offset ${this.pos}`,
        );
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

  private traverseHeaderPrefix(keyPath: readonly string[]): InternalTable {
    let container = this.root;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const seg = keyPath[i]!;
      if (!Object.hasOwn(container, seg)) {
        const next = createTable();
        this.setState(next, "implicit-header");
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
          const existingTable = existing as InternalTable;
          if (this.getState(existingTable) === "inline") {
            throw new TomlParseError(`Cannot extend inline table "${seg}"`);
          }
          container = existingTable;
        } else {
          throw new TomlParseError(`Cannot redefine non-table key "${seg}" as table`);
        }
      }
    }
    return container;
  }

  private resolveStandardTableHeader(keyPath: readonly string[]): InternalTable {
    const container = this.traverseHeaderPrefix(keyPath);
    const leaf = keyPath[keyPath.length - 1]!;

    if (!Object.hasOwn(container, leaf)) {
      const table = createTable();
      this.setState(table, "explicit-header");
      container[leaf] = table;
      return table;
    }

    const existing = container[leaf]!;
    if (!isTomlTable(existing)) {
      throw new TomlParseError(`Cannot redefine key "${leaf}" as table`);
    }
    const existingTable = existing as InternalTable;
    const state = this.getState(existingTable);
    if (state !== "implicit-header") {
      throw new TomlParseError(
        `Cannot redefine or reopen table "${keyPath.join(".")}"`,
      );
    }
    this.setState(existingTable, "explicit-header");
    return existingTable;
  }

  private resolveArrayTableHeader(keyPath: readonly string[]): InternalTable {
    const container = this.traverseHeaderPrefix(keyPath);
    const leaf = keyPath[keyPath.length - 1]!;

    let arr: TomlValue[];
    if (!Object.hasOwn(container, leaf)) {
      arr = [];
      this.arrayTables.add(arr);
      container[leaf] = arr;
    } else {
      const existing = container[leaf]!;
      if (!Array.isArray(existing) || !this.arrayTables.has(existing)) {
        throw new TomlParseError(
          `Cannot redefine key "${leaf}" as array of tables`,
        );
      }
      arr = existing;
    }

    const element = createTable();
    this.setState(element, "explicit-header");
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
        throw new TomlParseError(
          `Multi-line string is not allowed as key at offset ${this.pos}`,
        );
      }
      return this.parseBasicString();
    }
    if (ch === "'") {
      if (this.src.startsWith("'''", this.pos)) {
        throw new TomlParseError(
          `Multi-line string is not allowed as key at offset ${this.pos}`,
        );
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

  private parseKeyValue(
    target: InternalTable,
    scopeDottedTables: InternalTable[],
    insideInlineTable: boolean,
  ): void {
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
        this.setState(next, "dotted-open");
        scopeDottedTables.push(next);
        container[seg] = next;
        container = next;
      } else {
        const existing = container[seg]!;
        if (!isTomlTable(existing)) {
          throw new TomlParseError(`Cannot traverse through non-table key "${seg}"`);
        }
        const existingTable = existing as InternalTable;
        const state = this.getState(existingTable);
        if (state === "dotted-open") {
          container = existingTable;
        } else if (!insideInlineTable && state === "implicit-header") {
          // Dotted key traversing an implicit super-table created by a deeper
          // `[a.b.c]` header is valid in TOML v1.0, and binds `b` as dotted-open
          // for this block so a later `[a.b]` header cannot reopen it.
          this.setState(existingTable, "dotted-open");
          scopeDottedTables.push(existingTable);
          container = existingTable;
        } else {
          throw new TomlParseError(
            `Cannot traverse or mutate closed table "${seg}" via dotted key`,
          );
        }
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
      throw new TomlParseError("Unexpected end of input while parsing value");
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
      const code = ch.charCodeAt(0);
      if (isDisallowedControlChar(code)) {
        throw new TomlParseError(
          `Disallowed control character U+${code.toString(16).padStart(4, "0")} in basic string at offset ${this.pos}`,
        );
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
            if (isWs(c) || c === "\n") {
              this.pos += 1;
            } else if (c === "\r") {
              if (this.peek(1) === "\n") {
                this.pos += 2;
              } else {
                throw new TomlParseError(
                  `Bare CR not allowed in multiline basic string at offset ${this.pos}`,
                );
              }
            } else {
              break;
            }
          }
          continue;
        }
        out += this.parseEscapeSequence();
        continue;
      }

      if (ch === "\r") {
        if (this.peek(1) !== "\n") {
          throw new TomlParseError(
            `Bare CR not allowed in multiline basic string at offset ${this.pos}`,
          );
        }
        out += "\r\n";
        this.pos += 2;
        continue;
      }

      const code = ch.charCodeAt(0);
      if (ch !== "\n" && isDisallowedControlChar(code)) {
        throw new TomlParseError(
          `Disallowed control character U+${code.toString(16).padStart(4, "0")} in multiline basic string at offset ${this.pos}`,
        );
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
      const code = ch.charCodeAt(0);
      if (isDisallowedControlChar(code)) {
        throw new TomlParseError(
          `Disallowed control character U+${code.toString(16).padStart(4, "0")} in literal string at offset ${this.pos}`,
        );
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

      const ch = this.src[this.pos]!;
      if (ch === "\r") {
        if (this.peek(1) !== "\n") {
          throw new TomlParseError(
            `Bare CR not allowed in multiline literal string at offset ${this.pos}`,
          );
        }
        out += "\r\n";
        this.pos += 2;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (ch !== "\n" && isDisallowedControlChar(code)) {
        throw new TomlParseError(
          `Disallowed control character U+${code.toString(16).padStart(4, "0")} in multiline literal string at offset ${this.pos}`,
        );
      }
      out += ch;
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
    this.setState(table, "inline");
    const inlineDottedTables: InternalTable[] = [];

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
      this.parseKeyValue(table, inlineDottedTables, true);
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
        this.closeDottedScope(inlineDottedTables, "inline");
        return table;
      }
      throw new TomlParseError(
        `Expected "," or "}" in inline table at offset ${this.pos}`,
      );
    }
  }

  private parsePrimitive(): number | bigint | boolean | TomlDateTime {
    const start = this.pos;
    // Handle RFC 3339 date-time with a single space separator (e.g. "2026-01-01 12:00:00Z").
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
          ch === " " &&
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

    // Hex / Octal / Binary integers (lossless via BigInt)
    if (/^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/u.test(token)) {
      return BigInt(`0x${token.slice(2).replace(/_/gu, "")}`);
    }
    if (/^0o[0-7](?:_?[0-7])*$/u.test(token)) {
      return BigInt(`0o${token.slice(2).replace(/_/gu, "")}`);
    }
    if (/^0b[01](?:_?[01])*$/u.test(token)) {
      return BigInt(`0b${token.slice(2).replace(/_/gu, "")}`);
    }

    // Decimal integer (lossless via BigInt; strip leading "+" which BigInt rejects)
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/u.test(token)) {
      const cleaned = token.replace(/_/gu, "");
      const normalized = cleaned.startsWith("+") ? cleaned.slice(1) : cleaned;
      return BigInt(normalized);
    }

    // Float
    if (
      /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/u.test(
        token,
      )
    ) {
      return Number(token.replace(/_/gu, ""));
    }

    const dateTime = parseDateTimeToken(token);
    if (dateTime !== null) {
      return dateTime;
    }

    throw new TomlParseError(`Invalid TOML value "${token}" at offset ${start}`);
  }
}

/**
 * Parse a TOML v1.0 document fail-closed. Accepts a UTF-8 byte buffer (`Uint8Array`)
 * or a valid Unicode string; returns `{ ok: false, error }` on invalid UTF-8,
 * unpaired UTF-16 surrogates, syntax violations, or invalid structure.
 */
export function parseToml(content: string | Uint8Array): TomlParseResult {
  try {
    const text =
      content instanceof Uint8Array
        ? // Keep the BOM in the decoded text: the parser strips exactly one
          // leading BOM, so string and byte inputs behave identically.
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content)
        : content;
    const parser = new TomlParser(text);
    return { ok: true, value: parser.parse() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
