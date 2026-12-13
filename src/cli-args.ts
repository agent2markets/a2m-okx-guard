import fs from 'node:fs';
import {
  DEFAULT_A2M_ENDPOINT,
  DEFAULT_CREDENTIALS_PATH,
  loadCredentials,
} from './auth/credentials.js';
import { expandHome, loadMandate, MandateSchema, type MandateConfig } from './config/mandate-schema.js';

export const KNOWN_SUBCOMMANDS = new Set([
  'setup',
  'login',
  'logout',
  'uninstall',
  'init',
  'wrap',
  'verify',
  'status',
  'kill',
  'unkill',
]);

export interface ParsedProxyInvocation {
  mandatePath?: string;
  endpoint?: string;
  token?: string;
  credentialsPath?: string;
  mode?: 'control_plane' | 'standalone';
  downstreamCommand: string;
  downstreamArgs: string[];
}

export function parseProxyInvocation(argv: string[]): ParsedProxyInvocation {
  const isWrap = argv[0] === 'wrap';
  const rest = isWrap ? argv.slice(1) : argv.slice();

  const sep = rest.indexOf('--');
  const beforeSep = sep >= 0 ? rest.slice(0, sep) : rest;
  const afterSep = sep >= 0 ? rest.slice(sep + 1) : [];

  let mandatePath: string | undefined;
  let endpoint: string | undefined;
  let token: string | undefined;
  let credentialsPath: string | undefined;
  let mode: 'control_plane' | 'standalone' | undefined;
  const passthroughOkxArgs: string[] = [];

  for (let i = 0; i < beforeSep.length; i++) {
    const arg = beforeSep[i];
    const next = beforeSep[i + 1];
    if (arg === '--mandate' && next) {
      mandatePath = next;
      i++;
    } else if (arg === '--endpoint' && next) {
      endpoint = next;
      i++;
    } else if (arg === '--token' && next) {
      token = next;
      i++;
    } else if (arg === '--credentials' && next) {
      credentialsPath = next;
      i++;
    } else if (arg === '--mode' && (next === 'control_plane' || next === 'standalone')) {
      mode = next;
      i++;
    } else {
      passthroughOkxArgs.push(arg);
    }
  }

  let downstreamCommand: string;
  let downstreamArgs: string[];

  if (afterSep.length > 0) {
    [downstreamCommand, ...downstreamArgs] = afterSep;
  } else if (passthroughOkxArgs.length > 0) {
    downstreamCommand = 'npx';
    downstreamArgs = ['-y', '@okx_ai/okx-trade-mcp', ...passthroughOkxArgs];
  } else {
    downstreamCommand = 'npx';
    downstreamArgs = ['-y', '@okx_ai/okx-trade-mcp', '--profile', 'demo'];
  }

  return {
    mandatePath,
    endpoint,
    token,
    credentialsPath,
    mode,
    downstreamCommand,
    downstreamArgs,
  };
}

function normalizeAuditPaths(parsed: MandateConfig): MandateConfig {
  return {
    ...parsed,
    control_plane: parsed.control_plane
      ? {
          ...parsed.control_plane,
          credentials_path: expandHome(parsed.control_plane.credentials_path),
        }
      : undefined,
    audit: {
      path: expandHome(parsed.audit.path),
      ledger_path: expandHome(parsed.audit.ledger_path),
      signing_key_path: expandHome(parsed.audit.signing_key_path),
      kill_switch_path: expandHome(parsed.audit.kill_switch_path),
    },
  };
}

export function resolveRuntimeMandate(params: {
  mandatePath?: string;
  endpoint?: string;
  token?: string;
  credentialsPath?: string;
  mode?: 'control_plane' | 'standalone';
  defaultMandatePath?: string;
  env?: NodeJS.ProcessEnv;
}): MandateConfig {
  const env = params.env ?? process.env;
  const credentialsPath = params.credentialsPath ?? env.A2M_CREDENTIALS_PATH ?? DEFAULT_CREDENTIALS_PATH;
  const envEndpoint = params.endpoint ?? env.A2M_API_URL;
  const envToken = params.token ?? env.A2M_AGENT_TOKEN;
  const envMode =
    params.mode ??
    (env.A2M_MODE === 'standalone' || env.A2M_MODE === 'control_plane' ? env.A2M_MODE : undefined);

  const defaultMandateFile = expandHome(params.defaultMandatePath ?? '~/.a2m/mandate.yaml');

  const applyOverrides = (base: MandateConfig): MandateConfig => {
    const resolvedMode = envMode ?? (params.endpoint && envToken ? 'control_plane' : base.mode);
    const resolvedEndpoint = envEndpoint ?? base.control_plane?.endpoint ?? DEFAULT_A2M_ENDPOINT;
    const resolvedToken = envToken ?? base.control_plane?.agent_token;

    if (resolvedMode === 'control_plane') {
      return {
        ...base,
        mode: 'control_plane',
        control_plane: {
          endpoint: resolvedEndpoint,
          agent_token: resolvedToken,
          credentials_path: expandHome(credentialsPath),
          timeout_ms: base.control_plane?.timeout_ms ?? 5000,
          fallback_policy: 'fail_closed',
        },
      };
    }
    return {
      ...base,
      mode: 'standalone',
    };
  };

  if (params.mandatePath) {
    return applyOverrides(loadMandate(params.mandatePath));
  }

  if (envEndpoint && envToken && envMode !== 'standalone') {
    const parsed = MandateSchema.parse({
      mandate_id: 'mnd_a2m_service',
      mode: 'control_plane',
      control_plane: {
        endpoint: envEndpoint,
        agent_token: envToken,
        credentials_path: credentialsPath,
      },
    });
    return normalizeAuditPaths(parsed);
  }

  if (fs.existsSync(defaultMandateFile)) {
    return applyOverrides(loadMandate(defaultMandateFile));
  }

  const storedCreds = loadCredentials(credentialsPath);
  if (storedCreds) {
    const parsed = MandateSchema.parse({
      mandate_id: 'mnd_a2m_service',
      mode: envMode ?? 'control_plane',
      control_plane: {
        endpoint: envEndpoint ?? storedCreds.endpoint,
        agent_token: envToken,
        credentials_path: credentialsPath,
      },
    });
    return normalizeAuditPaths(parsed);
  }

  if (envToken) {
    const parsed = MandateSchema.parse({
      mandate_id: 'mnd_a2m_service',
      mode: envMode ?? 'control_plane',
      control_plane: {
        endpoint: envEndpoint ?? DEFAULT_A2M_ENDPOINT,
        agent_token: envToken,
        credentials_path: credentialsPath,
      },
    });
    return normalizeAuditPaths(parsed);
  }

  throw new Error(
    'No A2M configuration found. Run "npx @a2m-protocol/okx-guard setup" first (or pass --mandate / --token).'
  );
}
