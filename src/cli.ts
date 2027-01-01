#!/usr/bin/env node
import { accessSync, chownSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { FileSessionStore, type Session, type Transport } from 'tsvesync';
import { type CliIO as LoginIO, createPrompter, runCli as runLogin } from 'tsvesync/cli';
import { type Config, parseConfig } from './config';
import { Redactor, clientOptions, sameUser, sessionPath } from './platform-client';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { errorMessage, silentLog } from './util/log';

const USAGE = `Usage:
  ${PLUGIN_NAME} login [--storage <homebridge dir>]
      Sign in to VeSync with the account from Homebridge's config.json, complete
      two-factor authentication, trust this device and save the session.
      If the Homebridge log asked for this command, the plugin picks the
      session up without a restart. Otherwise restart Homebridge afterwards.
      --storage <dir>   Homebridge storage directory (default: ~/.homebridge,
                        then /var/lib/homebridge and /homebridge).

  ${PLUGIN_NAME} help`;

/** Storage directories of the official apt package and Docker images. */
export const FALLBACK_STORAGE = ['/var/lib/homebridge', '/homebridge'];

export interface CliIO {
  out(line: string): void;
  err(line: string): void;
  ask(prompt: string, hidden?: boolean): Promise<string>;
  /** Overrides for tests. */
  home?: string;
  fallbackStorage?: readonly string[];
  transport?: Transport;
  delegate?: (argv: string[], io: LoginIO) => Promise<number>;
  /** Effective user id; 0 means the session file is handed to the owner of the storage directory. */
  uid?: number;
  chown?: (path: string, uid: number, gid: number) => void;
}

class CliError extends Error {}
class UsageError extends CliError {}

const expand = (path: string, home: string): string =>
  resolve(path === '~' || path.startsWith('~/') ? join(home, path.slice(1)) : path);

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

function readConfig(storage: string, io: CliIO): Config {
  const file = join(storage, 'config.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (missing(e)) {
      throw new CliError(`No Homebridge configuration at ${file}. Pass the Homebridge storage directory with --storage <dir> (for example /var/lib/homebridge).`);
    }
    if (codeOf(e) === 'EACCES') throw new CliError(`Permission denied reading ${file}. Run this command as the user that runs Homebridge.`);
    throw new CliError(`Could not read ${file}: ${errorMessage(e)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // The parser's message can quote file contents, including the password.
    throw new CliError(`${file} is not valid JSON.`);
  }
  const platforms = (parsed as { platforms?: unknown } | null)?.platforms;
  const names = [PLATFORM_NAME, `${PLUGIN_NAME}.${PLATFORM_NAME}`];
  const found = (Array.isArray(platforms) ? platforms : [])
    .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null && names.includes((p as { platform?: string }).platform ?? ''));
  if (!found.length) throw new CliError(`No "${PLATFORM_NAME}" platform is configured in ${file}.`);
  if (found.length > 1) throw new CliError(`"${PLATFORM_NAME}" is configured more than once in ${file}.`);

  const raw = found[0];
  // Only the account settings matter here.
  const config = parseConfig({
    username: raw.username, password: raw.password, usernameFile: raw.usernameFile, passwordFile: raw.passwordFile,
    countryCode: raw.countryCode, apiUrl: raw.apiUrl,
  }, { ...silentLog, warn: (m) => io.err(m) });
  if (config.credentialError) throw new CliError(`${config.credentialError} (${file}).`);
  return config;
}

const missing = (e: unknown): boolean => codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR';

/** First candidate holding a config.json. One that cannot be inspected counts, so the permission error is reported. */
function findStorage(candidates: readonly string[]): string {
  for (const dir of candidates) {
    try {
      statSync(join(dir, 'config.json'));
      return dir;
    } catch (e) {
      if (!missing(e)) return dir;
    }
  }
  throw new CliError(`No Homebridge configuration found in ${candidates.join(', ')}. Pass the Homebridge storage directory with --storage <dir>.`);
}

/** Fail before the login, and any verification it asks for, when the session could not be saved. */
async function checkWritable(file: string, store: FileSessionStore): Promise<void> {
  const dir = dirname(file);
  try {
    await store.load();
    let target = dir;
    try {
      if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
    } catch (e) {
      if (!missing(e)) throw e;
      target = dirname(dir);
    }
    accessSync(target, constants.W_OK | constants.X_OK);
  } catch (e) {
    const denied = ['EACCES', 'EPERM'].includes(codeOf(e) ?? '');
    throw new CliError(`Cannot save the session to ${file}: ${errorMessage(e)}.`
      + (denied ? ' Run this command in the Homebridge UI terminal or as the user that runs Homebridge.' : ''));
  }
}

/** The library's login command points to a flag this one does not have. */
const reword = (line: string): string =>
  line.replace(/Run the login command again with --country XX, using the country of your VeSync account\./,
    'Set countryCode in the plugin configuration to the country of your VeSync account and run this command again.');

/** When run as root, give the session to the user Homebridge runs as so it can be read. */
function fixOwner(storage: string, file: string, io: CliIO): void {
  if ((io.uid ?? process.getuid?.()) !== 0) return;
  try {
    const { uid, gid } = statSync(storage);
    if (uid === 0) return;
    const chown = io.chown ?? chownSync;
    chown(dirname(file), uid, gid);
    chown(file, uid, gid);
  } catch (e) {
    io.err(`Could not change the owner of ${file}: ${errorMessage(e)}`);
  }
}

async function login(storage: string, io: CliIO): Promise<number> {
  const config = readConfig(storage, io);
  const file = sessionPath(storage);
  const redactor = new Redactor({ username: '', password: config.password });
  const store = new FileSessionStore(file);
  await checkWritable(file, store);
  const read = async (): Promise<Session | null> => {
    const s = await store.load().catch(() => null);
    redactor.addSession(s);
    return s;
  };
  const before = await read();

  io.out(`Signing in to VeSync with the account from ${join(storage, 'config.json')}`);
  const code = await (io.delegate ?? runLogin)(['login', '--session', file, '--trust'], {
    env: {},
    clientOptions: clientOptions(config),
    out: (l) => io.out(redactor.clean(l)),
    err: (l) => io.err(redactor.clean(reword(l))),
    ask: (p, hidden) => io.ask(p, hidden),
    ...(io.transport ? { transport: io.transport } : {}),
  });

  const after = await read();
  const saved = after !== null && sameUser(after.username, config.username) && (code === 0 || after.token !== before?.token);
  if (!saved) {
    if (code === 0) throw new CliError(`The session was not saved to ${file}.`);
    return code;
  }
  fixOwner(storage, file, io);
  if (code !== 0) io.err('The session was saved anyway. VeSync may ask for verification again when it expires.');
  // The plugin watches the session file only while it waits for two-factor sign-in.
  io.out('If the Homebridge log asked for this command, the plugin connects within a few seconds. Otherwise restart Homebridge.');
  return 0;
}

/** Run one command and resolve with the exit code. */
export async function runCli(argv: string[], io: CliIO): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, allowPositionals: true, options: { storage: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    } catch (e) {
      throw new UsageError(errorMessage(e));
    }
    const { values, positionals: [command, ...rest] } = parsed;
    if (values.help || command === 'help') {
      io.out(USAGE);
      return 0;
    }
    if (command !== 'login') throw new UsageError(command ? `Unknown command: ${command}` : 'Missing command.');
    if (rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`);
    if (values.storage !== undefined && !values.storage.trim()) throw new UsageError('--storage expects a directory.');
    const home = io.home ?? homedir();
    const storage = values.storage === undefined
      ? findStorage([join(home, '.homebridge'), ...(io.fallbackStorage ?? FALLBACK_STORAGE)])
      : expand(values.storage, home);
    return await login(storage, io);
  } catch (e) {
    io.err(errorMessage(e));
    if (!(e instanceof UsageError)) return 1;
    io.err(USAGE);
    return 2;
  }
}

/** Entry point for the terminal. */
export async function main(argv: string[], stdin: NodeJS.ReadableStream = process.stdin,
  stdout: { write(s: string): unknown } = process.stdout, stderr: { write(s: string): unknown } = process.stderr): Promise<number> {
  const prompter = createPrompter(stdin, stderr);
  try {
    return await runCli(argv, {
      out: (l) => { stdout.write(`${l}\n`); },
      err: (l) => { stderr.write(`${l}\n`); },
      ask: prompter.ask,
    });
  } finally {
    prompter.close();
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
