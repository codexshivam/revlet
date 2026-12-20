// Baseline filename and media-type policy. A pass still requires content scanning.
const executable = /\.(?:exe|com|scr|pif|msi|msp|cpl|dll|bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|reg|jar|chm|iso|img|apk|sh|command|dmg|pkg)$/i;
const executableMime = new Set([
  'application/x-msdownload', 'application/x-dosexec', 'application/x-msdos-program',
  'application/x-executable', 'application/x-sh', 'application/x-shellscript',
  'application/javascript', 'text/javascript', 'application/java-archive',
]);
export function dangerousAttachment(file: { name: string; type?: string }) {
  const name = file.name.normalize('NFKC').replace(/[.\s]+$/u, '');
  return /[\u202A-\u202E\u2066-\u2069]/u.test(name) || name.includes(String.fromCharCode(0)) || executable.test(name)
    || executableMime.has((file.type || '').split(';')[0].trim().toLowerCase());
}
