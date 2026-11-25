export function parseGuestEmails(input: string) {
  const emails: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const address of input.split(',').map((part) => part.trim()).filter(Boolean)) {
    if (!/^[^\s@<>,;]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(address)) {
      invalid.push(address);
    } else if (!seen.has(address.toLowerCase())) {
      seen.add(address.toLowerCase());
      emails.push(address);
    }
  }
  return { emails, invalid };
}
