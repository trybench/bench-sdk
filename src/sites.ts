/**
 * Which site an address really opens, whether it imitates a known sign-in provider, and whether a
 * login may happen there. Pure string rules, used by the guard. The Python package has the same
 * rules (`bench_sdk._sites`); test/fixtures/phishing_parity.json holds both to the same answers.
 */

/** Sign-in pages trusted when the app names no `loginHosts`. Exact hosts: anyone can publish a page under sites.google.com. */
export const DEFAULT_LOGIN_HOSTS: readonly string[] = [
 "accounts.google.com", "login.microsoftonline.com", "login.microsoft.com", "login.live.com", "github.com",
 "account.apple.com", "appleid.apple.com", "idmsa.apple.com", "signin.aws.amazon.com", "*.signin.aws.amazon.com",
 "www.amazon.com", "www.paypal.com", "www.facebook.com", "www.instagram.com", "www.linkedin.com", "www.dropbox.com",
];

/** Name -> the provider's own domains (their subdomains included). */
const BRANDS: Record<string, readonly string[]> = {
 google: ["google.com", "googleapis.com", "googleusercontent.com", "withgoogle.com", "goog"],
 gmail: ["gmail.com", "google.com", "goog"],
 microsoft: ["microsoft.com", "microsoftonline.com", "live.com", "office.com", "azure.com", "windows.net"],
 microsoftonline: ["microsoftonline.com", "microsoftonline-p.com"],
 office365: ["office365.com", "office.com", "microsoft.com"],
 outlook: ["outlook.com", "office.com", "office365.com", "live.com", "microsoft.com"],
 apple: ["apple.com", "icloud.com"],
 icloud: ["icloud.com", "apple.com"],
 github: ["github.com", "githubusercontent.com"],
 amazon: ["amazon.com", "amazonaws.com", "aws"],
 paypal: ["paypal.com"],
 facebook: ["facebook.com", "meta.com"],
 instagram: ["instagram.com"],
 linkedin: ["linkedin.com"],
 dropbox: ["dropbox.com"],
 docusign: ["docusign.com", "docusign.net"],
};
const TYPO_BRANDS = ["google", "microsoft", "github", "amazon", "paypal", "facebook", "instagram", "linkedin", "dropbox"];
/** Real words and companies one letter away from a name above. */
const NOT_TYPOS = new Set(["goggle", "goggles", "goole", "paypay"]);
const LOGIN_WORDS = new Set([
 "login", "logon", "signin", "signon", "sign", "accounts", "account", "auth", "oauth", "sso", "verify",
 "verification", "password", "secure", "security", "recovery", "mfa", "2fa", "billing", "console",
]);
const CONFUSABLE = new Map<string, string>(Object.entries({
 "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ԛ": "q", "ԝ": "w",
 "һ": "h", "ӏ": "l", "к": "k", "м": "m", "т": "t", "в": "b", "н": "h", "ɡ": "g", "ı": "i", "ɩ": "i", "ḷ": "l", "ⅼ": "l", "α": "a", "ο": "o", "ρ": "p",
 "ν": "v", "ι": "i", "κ": "k", "τ": "t", "υ": "u", "ε": "e", "ø": "o", "ł": "l", "đ": "d", "0": "o", "1": "l", "3": "e", "5": "s",
}));

/** RFC 3492 decoding of what follows "xn--"; undefined when invalid. */
function punycode(input: string): string | undefined {
 if (!/^[a-z0-9][a-z0-9-]*$/.test(input)) return undefined;
 const cut = input.lastIndexOf("-");
 const out = cut > 0 ? [...input.slice(0, cut)].map(c => c.charCodeAt(0)) : [];
 let n = 128, i = 0, bias = 72;
 for (let at = cut > 0 ? cut + 1 : 0; at < input.length;) {
  const old = i;
  for (let w = 1, k = 36; ; k += 36) {
   if (at >= input.length) return undefined;
   const c = input.charCodeAt(at++);
   const digit = c >= 48 && c <= 57 ? c - 22 : c >= 97 && c <= 122 ? c - 97 : -1;
   if (digit < 0) return undefined;
   i += digit * w;
   const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
   if (digit < t) break;
   w *= 36 - t;
   if (i > 0x7fffffff || w > 0x7fffffff) return undefined;
  }
  const size = out.length + 1;
  let delta = old === 0 ? Math.floor((i - old) / 700) : Math.floor((i - old) / 2);
  delta += Math.floor(delta / size);
  let k = 0;
  while (delta > 455) { delta = Math.floor(delta / 35); k += 36 }
  bias = k + Math.floor(36 * delta / (delta + 38));
  n += Math.floor(i / size);
  i %= size;
  if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return undefined;
  out.splice(i++, 0, n);
 }
 return String.fromCodePoint(...out);
}

/** The host a browser would open, in one canonical (Unicode) form; "" when the address names no web host. */
export function siteOf(address: string): string {
 let rest = String(address).slice(0, 4096).replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\r\n]/g, "").replace(/\\/g, "/");
 const web = /^https?:\/*/i.exec(rest);
 if (web) rest = rest.slice(web[0].length);
 else if (rest.startsWith("//")) rest = rest.replace(/^\/+/, "");
 else if (/^[a-z][a-z0-9+.-]*:(?![0-9])/i.test(rest)) return "";
 let host = rest.split(/[/?#]/, 1)[0];
 host = host.slice(host.lastIndexOf("@") + 1);
 if (host.startsWith("[")) return /^\[[0-9a-f:.]+\]/i.exec(host)?.[0].slice(1, -1).toLowerCase() ?? "";
 host = host.replace(/:[0-9]*$/, "");
 if (host.includes("%")) { try { host = decodeURIComponent(host) } catch { return "" } }
 host = host.normalize("NFKC").toLowerCase().replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").replace(/\u3002/g, ".").replace(/\.+$/, "");
 if (!host || /[\x00-\x20/\\@:?#<>"']/.test(host)) return "";
 return host.split(".").map(label => label.startsWith("xn--") ? punycode(label.slice(4)) ?? label : label).join(".");
}
const within = (host: string, domain: string) => host === domain || host.endsWith("." + domain);

/** A site list covers a host and its subdomains (the `allowedHosts` rule). */
export function inSites(host: string, sites: readonly string[]): boolean {
 return !!host && sites.some(raw => { const entry = siteOf(String(raw).trim().replace(/^\*?\.+/, "")); return !!entry && within(host, entry) });
}
/** A login list is exact, unless an entry starts with "*.". */
function inLoginHosts(host: string, hosts: readonly string[]): boolean {
 return !!host && hosts.some(raw => {
  const text = String(raw).trim();
  const entry = siteOf(text.replace(/^\*\./, ""));
  return !!entry && (text.startsWith("*.") ? host.endsWith("." + entry) : host === entry);
 });
}
/** Whether a password or code may be entered on the page: a listed host, over https (or on this machine). */
export function loginAllowed(address: string, hosts: readonly string[] | undefined): boolean {
 const host = siteOf(address);
 const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
 return (local || /^[\x00-\x20]*https:/i.test(address)) && inLoginHosts(host, hosts ?? DEFAULT_LOGIN_HOSTS);
}

const plain = (label: string) => [...label.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")].map(c => CONFUSABLE.get(c) ?? c).join("").replace(/rn/g, "m").replace(/vv/g, "w");
/** One letter added, missing, changed or swapped with its neighbour. */
function oneTypo(a: string, b: string): boolean {
 if (a === b || Math.abs(a.length - b.length) > 1) return false;
 let i = 0;
 while (i < a.length && i < b.length && a[i] === b[i]) i++;
 if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
 if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
 return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}
/** The provider a host imitates ("google" for accounts-google.example), or undefined. A heuristic. */
export function imitates(host: string): string | undefined {
 const labels = host.split(".");
 if (labels.length < 2) return undefined;
 const words = labels.slice(0, -1).join("-").split("-").filter(Boolean);
 const plainWords = labels.slice(0, -1).map(plain).join("-").split("-").filter(Boolean);
 const loginWord = words.some(w => LOGIN_WORDS.has(w));
 for (const [brand, domains] of Object.entries(BRANDS)) {
  if (domains.some(domain => within(host, domain))) continue;
  // The provider's own country domains: google.de, amazon.co.uk, google.com.br.
  const names = [brand, ...domains.filter(d => d.endsWith(".com")).map(d => d.slice(0, -4))].join("|");
  if (new RegExp(`(?:^|\\.)(?:${names})\\.(?:[a-z]{2,3}|(?:com|co)\\.[a-z]{2})$`).test(host)) continue;
  if (domains.some(domain => domain.includes(".") && ("." + host).replace(/-/g, ".").includes("." + domain.replace(/-/g, ".") + "."))) return brand;
  const named = (list: string[]) => list.some(w => w === brand || (w.startsWith(brand) && LOGIN_WORDS.has(w.slice(brand.length))) || (w.endsWith(brand) && LOGIN_WORDS.has(w.slice(0, -brand.length))));
  if (named(words)) { if (loginWord || !words.includes(brand)) return brand; continue }
  if (named(plainWords)) return brand;
  if (TYPO_BRANDS.includes(brand) && words.some(w => w !== brand + "s" && !NOT_TYPOS.has(w) && oneTypo(w, brand))) return brand;
 }
 return undefined;
}

/** Text that names a password or one-time-code field. */
export const CREDENTIAL_FIELD = /pass(?:wor[dt]|wd|code|phrase)|totp|(?<![a-z])(?:pwd|otp|mfa|2fa)(?![a-z])|(?:otp|mfa|2fa|verification|authenticat(?:or|ion))[\s_-]?code|one[\s_-]?time[\s_-]?(?:code|pass|pin)|two[\s_-]?factor/i;
