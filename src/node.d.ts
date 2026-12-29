// Ambient declarations for the Node.js built-ins used by the worker and CLI.
// Keeps the repository zero-dependency without installing @types/node.

declare namespace NodeJS {
  interface ProcessEnv {
    [key: string]: string | undefined
  }
  interface ErrnoException extends Error {
    code?: string
    errno?: number
    path?: string
    syscall?: string
  }
  interface ReadableStream {
    readonly isTTY?: boolean
  }
  interface WritableStream {
    write(chunk: string): boolean
  }
  interface Process {
    readonly pid: number
    readonly version: string
    readonly platform: string
    readonly argv: string[]
    readonly execPath: string
    readonly env: ProcessEnv
    readonly stdin: ReadableStream
    readonly stdout: WritableStream
    readonly stderr: WritableStream
    exitCode?: number
    cwd(): string
    kill(pid: number, signal?: number | string): boolean
  }
}

declare const process: NodeJS.Process

declare const Buffer: {
  from(input: string, encoding?: string): Uint8Array & { toString(encoding?: string): string }
  alloc(size: number): Uint8Array & { toString(encoding?: string): string }
}

declare module 'node:fs' {
  export function watch(path: string, options: { persistent: boolean }, listener: (event: string, name: string | null) => void): {
    close(): void
    on(event: 'error', listener: (error: Error) => void): void
  }
  export const constants: {
    readonly F_OK: number
    readonly R_OK: number
    readonly W_OK: number
    readonly X_OK: number
  }
  export interface Stats {
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
    size: number
    mtimeMs: number
    ctimeMs: number
    ino: number
    dev: number
    birthtimeMs: number
  }
  export function accessSync(path: string, mode?: number): void
  export function chmodSync(path: string, mode: number): void
  export function closeSync(fd: number): void
  export function existsSync(path: string): boolean
  export function fsyncSync(fd: number): void
  export const realpathSync: {
    (path: string): string
    native(path: string): string
  }
  export function lstatSync(path: string): Stats
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): string | undefined
  export function mkdtempSync(prefix: string): string
  export function openSync(path: string, flags: string, mode?: number): number
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string | number, encoding: 'utf8'): string
  export function readlinkSync(path: string): string
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number
  export function renameSync(oldPath: string, newPath: string): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function statSync(path: string): Stats
  export function symlinkSync(target: string, path: string, type?: string): void
  export function unlinkSync(path: string): void
  export function writeFileSync(path: string, data: string, encoding?: 'utf8' | { encoding: 'utf8'; flag: string; mode: number }): void
  export function writeSync(
    fd: number,
    buffer: string,
    offset?: number | null,
    encoding?: 'utf8'
  ): number
}

declare module 'node:path' {
  export function basename(path: string, suffix?: string): string
  export function dirname(path: string): string
  export function extname(path: string): string
  export function isAbsolute(path: string): boolean
  export function join(...paths: string[]): string
  export function relative(from: string, to: string): string
  export function resolve(...paths: string[]): string
  export const sep: string
  export const delimiter: string
}

declare module 'node:os' {
  export function homedir(): string
  export function platform(): string
  export function tmpdir(): string
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: string): Hash
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    input?: string
    windowsHide?: boolean
    encoding?: 'utf8'
    timeout?: number
    maxBuffer?: number
    env?: NodeJS.ProcessEnv
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): { stdin: { end(value?: string): void; on(event: 'error', listener: (err: Error) => void): void } | null }
  export function execFileSync(file: string, args?: readonly string[], options?: ExecFileOptions): string
}

declare module 'node:util' {
  export function promisify(
    fn: (
      file: string,
      args: readonly string[],
      options: import('node:child_process').ExecFileOptions,
      callback: (error: Error | null, stdout: string, stderr: string) => void
    ) => void
  ): (
    file: string,
    args: readonly string[],
    options?: import('node:child_process').ExecFileOptions
  ) => Promise<{ stdout: string; stderr: string }>
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
  export function pathToFileURL(path: string): URL
}

declare module 'node:readline/promises' {
  export interface Interface {
    question(query: string): Promise<string>
    close(): void
  }
  export function createInterface(options: {
    input: NodeJS.ReadableStream
    output: NodeJS.WritableStream
  }): Interface
}

declare module 'node:v8' {
  export function serialize(value: unknown): Uint8Array
  export function deserialize(buffer: Uint8Array): unknown
}
