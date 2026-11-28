import { maskCommandLine, maskEnvText, MASK } from '../widgets/runtime/mask-secrets';

/** Command text with likely secrets replaced by '********'. Works on multi-line text. */
export function redactCommandText(text: string): string {
  // Rule 1: Apply maskEnvText and maskCommandLine to each line
  const lines = text.split('\n');
  const maskedLines = lines.map(line => {
    // Apply maskEnvText first, then maskCommandLine
    const envMasked = maskEnvText(line);
    return maskCommandLine(envMasked);
  });
  
  let result = maskedLines.join('\n');
  
  // Rule 2: Handle -p flag for mysql, mariadb, sshpass
  result = result.replace(
    /(\b(mariadb|mysql|sshpass)\s+.*?)(-\p\s*)([^-\s]+)/g,
    (match, prefix, cmd, dashP, value) => {
      return prefix + dashP + MASK;
    }
  );
  
  // Rule 3: HTTP auth headers
  result = result.replace(
    /(-H\s*['"]?)([^\s:]+):\s*(?:Bearer|Basic|Token)\s+([^'\s]*)(['"]?)/gi,
    (match, prefix, header, credential, suffix) => {
      return prefix + header + ': ' + credential.split(' ')[0] + ' ' + MASK + suffix;
    }
  );
  
  // Rule 4: URL credentials
  result = result.replace(
    /(https?:\/\/)([^@]*):([^@]*@)/g,
    (match, protocol, user, password) => {
      return protocol + user + ':' + MASK + '@';
    }
  );
  
  // Rule 5: Known token shapes
  // GitHub tokens
  result = result.replace(/(ghp_|gho_|ghs_|github_pat_)[a-zA-Z0-9]{10,}/g, MASK);
  
  // OpenAI/Anthropic style tokens
  result = result.replace(/sk-[a-zA-Z0-9]{20,}/g, MASK);
  
  // Slack tokens
  result = result.replace(/xox[abpr]-[0-9A-Z]{10,}/g, MASK);
  
  // AWS tokens
  result = result.replace(/AKIA[0-9A-Z]{16}/g, MASK);
  
  // JWT tokens (three base64url parts separated by dots)
  result = result.replace(/([a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,})/g, MASK);
  
  // Rule 6: Lowercase assignments outside env syntax
  result = result.replace(/([^=]*[?&])(password|token|secret|key)=([^&\s]*)/gi, (match, prefix, key, value) => {
    return prefix + key + '=' + MASK;
  });
  
  return result;
}
