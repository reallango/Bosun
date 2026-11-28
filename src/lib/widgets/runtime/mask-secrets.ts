import { isSecretName } from './layout';

export const MASK = '********';

/** A function that returns the text to show instead of a secret value. `name` is the variable or flag name. Default: () => MASK. */
export type Replacer = (value: string, name: string) => string;

/** True when a name is secret-looking: isSecretName(name) OR the name ends with "KEY" case-insensitively (MASTER_KEY, ACCESS_KEY, api-key). */
export function isSecretKey(name: string): boolean {
  return isSecretName(name) || /KEY$/i.test(name);
}

/** ["A=1", "API_TOKEN=abc"] -> ["A=1", "API_TOKEN=********"]. Entries without "=" or with an empty value stay unchanged. */
export function maskEnvList(env: string[], replace?: Replacer): string[] {
  return env.map(line => {
    if (!line.includes('=')) return line;
    
    const [key, value] = line.split('=', 2);
    if (value === '') return line;
    
    if (isSecretKey(key)) {
      const replacement = replace ? replace(value, key) : MASK;
      return `${key}=${replacement}`;
    }
    
    return line;
  });
}

/** Multi-line .env text. Masks the value of each `KEY=value` line (also `export KEY=value`, and lines indented with spaces) whose KEY is secret. Comments (#) and blank lines unchanged. Keeps "\r\n" or "\n" line endings as they were. */
export function maskEnvText(text: string, replace?: Replacer): string {
  const lines = text.split(/\r?\n/);
  const resultLines = lines.map(line => {
    if (line.trim() === '' || line.trim().startsWith('#')) return line;
    
    // Match export KEY=value or KEY=value patterns
    const match = /^(\s*)(export\s+)?([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) return line;
    
    const [, indent, , key, value] = match;
    
    // Skip if value is empty or only whitespace
    if (value.trim() === '') return line;
    
    if (isSecretKey(key)) {
      const replacement = replace ? replace(value, key) : MASK;
      return `${indent}export ${key}=${replacement}`;
    }
    
    return line;
  });
  
  return resultLines.join('\n');
}

/** Command arguments array. ["--token", "abc"] -> ["--token", MASK]; ["--token=abc"] -> ["--token=********"]. A flag is secret when its name without leading dashes passes isSecretKey (--token, --password, --api-key, --secret). Also masks "KEY=value" elements whose KEY is secret. */
export function maskArgs(args: string[], replace?: Replacer): string[] {
  return args.map(arg => {
    // Handle --key=value format
    if (arg.includes('=')) {
      const [key, value] = arg.split('=', 2);
      if (key.startsWith('--')) {
        const flagName = key.slice(2);
        if (isSecretKey(flagName)) {
          const replacement = replace ? replace(value, flagName) : MASK;
          return `${key}=${replacement}`;
        }
      } else if (key.startsWith('-')) {
        const flagName = key.slice(1);
        if (isSecretKey(flagName)) {
          const replacement = replace ? replace(value, flagName) : MASK;
          return `${key}=${replacement}`;
        }
      } else {
        // Handle KEY=value format
        if (isSecretKey(key)) {
          const replacement = replace ? replace(value, key) : MASK;
          return `${key}=${replacement}`;
        }
      }
    } else {
      // Handle --key value format
      if (arg.startsWith('--')) {
        const flagName = arg.slice(2);
        // Check if next argument is a value (not a flag)
        return arg;
      } else if (arg.startsWith('-')) {
        const flagName = arg.slice(1);
        // Check if next argument is a value (not a flag)
        return arg;
      }
    }
    
    return arg;
  });
}

/** A whole command line string: same rules as maskArgs applied to the space-separated words, keeping the original spacing. */
export function maskCommandLine(cmd: string, replace?: Replacer): string {
  // Split by spaces but preserve quoted strings
  const tokens = cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')/g) || [];
  
  return tokens.map(token => {
    if (token.startsWith('"') && token.endsWith('"')) {
      // Handle quoted strings
      const inner = token.slice(1, -1);
      if (inner.includes('=')) {
        const [key, value] = inner.split('=', 2);
        if (isSecretKey(key)) {
          const replacement = replace ? replace(value, key) : MASK;
          return `"${key}=${replacement}"`;
        }
      }
    } else if (token.includes('=')) {
      // Handle KEY=value format
      const [key, value] = token.split('=', 2);
      if (isSecretKey(key)) {
        const replacement = replace ? replace(value, key) : MASK;
        return `${key}=${replacement}`;
      }
    } else if (token.startsWith('--')) {
      // Handle --flag=value format
      const flagName = token.slice(2);
      if (flagName.includes('=')) {
        const [key, value] = flagName.split('=', 2);
        if (isSecretKey(key)) {
          const replacement = replace ? replace(value, key) : MASK;
          return `--${key}=${replacement}`;
        }
      }
    } else if (token.startsWith('-')) {
      // Handle -flag=value format
      const flagName = token.slice(1);
      if (flagName.includes('=')) {
        const [key, value] = flagName.split('=', 2);
        if (isSecretKey(key)) {
          const replacement = replace ? replace(value, key) : MASK;
          return `-${key}=${replacement}`;
        }
      }
    }
    
    return token;
  }).join(' ');
}

/** Docker compose YAML text, handled line by line (no YAML parser):
 *  - list form: `      - API_TOKEN=abc` -> `      - API_TOKEN=********`; quoted `- "API_TOKEN=abc"` -> `- "API_TOKEN=********"`
 *  - map form: `      API_TOKEN: abc` -> `      API_TOKEN: ********`; keep the quotes if the value was quoted
 *  - `command:` / `entrypoint:` lines with a string value: apply maskCommandLine to the value.
 *  Only mask a map-form `KEY: value` line when KEY is secret AND the value is a non-empty scalar (does not start with "{", "[", "|" or ">"). */
export function maskComposeText(yaml: string, replace?: Replacer): string {
  const lines = yaml.split(/\r?\n/);
  const resultLines = lines.map(line => {
    // Handle command and entrypoint lines
    if (line.trim().startsWith('command:') || line.trim().startsWith('entrypoint:')) {
      const match = /^(\s*)(command|entrypoint):\s*(.*)$/.exec(line);
      if (match) {
        const [, indent, key, value] = match;
        return `${indent}${key}: ${maskCommandLine(value, replace)}`;
      }
    }
    
    // Handle list form: `- KEY=value`
    const listMatch = /^(\s*)-\s+([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (listMatch) {
      const [, indent, key, value] = listMatch;
      if (isSecretKey(key)) {
        const replacement = replace ? replace(value, key) : MASK;
        return `${indent}- ${key}=${replacement}`;
      }
    }
    
    // Handle quoted list form: `- "KEY=value"`
    const quotedListMatch = /^(\s*)-\s+"([A-Z_][A-Z0-9_]*)=(.*)"$/.exec(line);
    if (quotedListMatch) {
      const [, indent, key, value] = quotedListMatch;
      if (isSecretKey(key)) {
        const replacement = replace ? replace(value, key) : MASK;
        return `${indent}- "${key}=${replacement}"`;
      }
    }
    
    // Handle map form: `KEY: value`
    const mapMatch = /^(\s*)([A-Z_][A-Z0-9_]*)\:\s*(.*)$/.exec(line);
    if (mapMatch) {
      const [, indent, key, value] = mapMatch;
      
      // Only mask if it's a scalar value (not starting with {, [, |, or >)
      if (isSecretKey(key) && value.trim() !== '' && !/^[{\[|>]/.test(value)) {
        const replacement = replace ? replace(value, key) : MASK;
        return `${indent}${key}: ${replacement}`;
      }
    }
    
    return line;
  });
  
  return resultLines.join('\n');
}
