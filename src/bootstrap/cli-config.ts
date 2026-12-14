import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applicationChannel,
  applicationTarget,
  detectInstalledChannels,
  savedApplicationChannel,
  type ApplicationChannel,
  type ApplicationTarget,
} from '../application-target.js';
import { discover } from '../discovery.js';
import { atomicJson } from '../files.js';
import { bt } from '../i18n.js';
import { request } from '../ipc/client.js';
import { cliOption } from '../ipc/utils.js';
import {
  defaultAppSupportDir,
  defaultGravityBoxStateDir,
  isOwnedByCurrentUser,
  isWindows,
  pathsEqual,
} from '../platform/index.js';
import { withProcessLease } from '../process-lock.js';
import { loadProxyConfigFromStateDir } from '../proxy.js';

export interface InstalledChannelsState {
  channels: ApplicationChannel[];
  bothInstalled: boolean;
  effectiveChannel: ApplicationChannel;
}

export interface BootstrapCliConfig {
  stateDir: string;
  channelStateDir: string;
  geminiDir: string;
  homeDir: string;
  appSupportDir: string;
  channel: ApplicationChannel;
  appPath: string;
  profile: string;
  target: ApplicationTarget;
  explicitInstallState: InstalledChannelsState | null;
  fixture: { port: number; origin: string } | undefined;
  shortcutEnabled: boolean;
  explicitLocaleArg: string | undefined;
  effectiveInitialSystemLocales: string[] | undefined;
  configuredChannel: unknown;
  configuredHudEnabled: unknown;
  configuredTranslationEnabled: unknown;
  configuredAppLanguage: unknown;
  configuredAutoPricingSync: unknown;
  configuredAutoDictionarySync: unknown;
  configuredPrivacyMaskAccounts: unknown;
}

async function tryLoadEnvFile(envPath: string): Promise<void> {
  const envInfo = await lstat(envPath).catch(() => null);
  if (!envInfo || !envInfo.isFile() || envInfo.isSymbolicLink() || !isOwnedByCurrentUser(envInfo)) {
    return;
  }
  try {
    process.loadEnvFile?.(envPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      // ignore
    }
  }
}

export async function loadBootstrapCliConfig(
  args: string[],
  projectRoot: string
): Promise<{ action: 'exit' } | { action: 'run'; config: BootstrapCliConfig }> {
  if (process.cwd() !== '/' && pathsEqual(resolve(process.cwd()), projectRoot)) {
    await tryLoadEnvFile(join(projectRoot, '.env'));
  }

  const option = (name: string, fallback?: string) =>
    fallback === undefined ? cliOption(args, name) : cliOption(args, name, fallback);
  const command = option('--command');
  if (command) {
    console.log(JSON.stringify(await request(command)));
    return { action: 'exit' };
  }
  if (args.includes('--heal')) throw new Error(bt('main.heal_unsupported'));

  const stateDir = resolve(cliOption(args, '--state-dir', defaultGravityBoxStateDir()));
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stateInfo = await lstat(stateDir);
  if (!stateInfo.isDirectory() || stateInfo.isSymbolicLink() || !isOwnedByCurrentUser(stateInfo)) {
    throw new Error(bt('main.state_dir_mismatch'));
  }
  if (!isWindows()) await chmod(stateDir, 0o700);
  await tryLoadEnvFile(join(stateDir, '.env'));

  let configuredChannel: unknown;
  let configuredHudEnabled: unknown;
  let configuredTranslationEnabled: unknown;
  let configuredAppLanguage: unknown;
  let configuredAutoPricingSync: unknown;
  let configuredAutoDictionarySync: unknown;
  let configuredPrivacyMaskAccounts: unknown;
  try {
    const parsedCfg = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8')) as Record<string, unknown>;
    configuredChannel = parsedCfg.applicationChannel;
    configuredHudEnabled = parsedCfg.hudEnabled;
    configuredTranslationEnabled = parsedCfg.translationEnabled;
    configuredAppLanguage = parsedCfg.appLanguage;
    configuredAutoPricingSync = parsedCfg.autoPricingSyncEnabled;
    configuredAutoDictionarySync = parsedCfg.autoDictionarySyncEnabled;
    configuredPrivacyMaskAccounts = parsedCfg.privacyMaskAccounts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(bt('main.channel_config_unreadable'));
    }
  }

  loadProxyConfigFromStateDir(stateDir);

  const explicitLocaleArg = option('--locale');
  const explicitSystemLocalesArg = option('--system-locales');
  const initialSystemLocales = explicitSystemLocalesArg
    ? explicitSystemLocalesArg.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const effectiveInitialSystemLocales = initialSystemLocales?.length ? initialSystemLocales : undefined;

  const explicitChannelArg = option('--channel');
  const explicitAppArg = option('--app');
  const explicitProfileArg = option('--profile');
  const requestedChannel =
    explicitChannelArg !== undefined
      ? applicationChannel(explicitChannelArg)
      : savedApplicationChannel(configuredChannel);
  const hasExplicitAppAndProfile = Boolean(explicitAppArg && explicitProfileArg);
  const explicitInstallState: InstalledChannelsState | null = hasExplicitAppAndProfile
    ? { channels: [requestedChannel], bothInstalled: false, effectiveChannel: requestedChannel }
    : null;
  const channel: ApplicationChannel = (explicitChannelArg || explicitAppArg || explicitProfileArg)
    ? requestedChannel
    : detectInstalledChannels(requestedChannel).effectiveChannel;

  let appPath: string;
  let profile: string;
  if (hasExplicitAppAndProfile) {
    appPath = explicitAppArg!;
    profile = explicitProfileArg!;
  } else {
    const selectedTarget = applicationTarget(channel);
    appPath = explicitAppArg ?? selectedTarget.appPath;
    profile = explicitProfileArg ?? selectedTarget.profile;
  }
  const target: ApplicationTarget = applicationTarget(channel, undefined, { appPath, profile });
  const channelStateDir = stateDir;

  if (args.includes('--diagnose')) {
    const endpoint = await discover(appPath, profile);
    console.log(
      JSON.stringify(
        endpoint
          ? { found: true, pid: endpoint.pid, appVersion: endpoint.appVersion, legacyPatch: endpoint.legacyPatch, loopback: true }
          : { found: false }
      )
    );
    return { action: 'exit' };
  }

  const geminiDir = option('--gemini-dir', process.env.GRAVITYBOX_GEMINI_DIR || process.env.GEMINI_DIR || join(homedir(), '.gemini'))!;
  const homeDir = option('--home-dir', process.env.GRAVITYBOX_HOME_DIR || homedir())!;
  const appSupportDir = option('--app-support-dir', process.env.GRAVITYBOX_APP_SUPPORT_DIR || defaultAppSupportDir())!;

  let fixture: { port: number; origin: string } | undefined;
  if (option('--fixture-port')) {
    const port = Number(option('--fixture-port'));
    const origin = option('--fixture-origin');
    if (!Number.isInteger(port) || !origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
      throw new Error(bt('main.fixture_invalid'));
    }
    fixture = { port, origin };
  }

  return {
    action: 'run',
    config: {
      stateDir,
      channelStateDir,
      geminiDir,
      homeDir,
      appSupportDir,
      channel,
      appPath,
      profile,
      target,
      explicitInstallState,
      fixture,
      shortcutEnabled: Boolean(fixture),
      explicitLocaleArg,
      effectiveInitialSystemLocales,
      configuredChannel,
      configuredHudEnabled,
      configuredTranslationEnabled,
      configuredAppLanguage,
      configuredAutoPricingSync,
      configuredAutoDictionarySync,
      configuredPrivacyMaskAccounts,
    },
  };
}

/**
 * Preserve the original config once before migrating the retired Insiders channel to stable.
 */
export async function migrateLegacyInsidersConfig(stateDir: string, configuredChannel: unknown): Promise<void> {
  if (configuredChannel !== 'insiders') return;
  const configPath = join(stateDir, 'config.json');
  await withProcessLease(join(stateDir, 'config.json.lock'), async () => {
    const original = await readFile(configPath, 'utf8');
    const document = JSON.parse(original) as Record<string, unknown>;
    if (document.applicationChannel === 'insiders') {
      await writeFile(join(stateDir, 'config-before-stable-only.json'), original, { mode: 0o600, flag: 'wx' })
        .catch(error => {
          if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
        });
      await atomicJson(configPath, { ...document, applicationChannel: 'stable' });
    }
  }, { timeoutMs: 5000 });
}
