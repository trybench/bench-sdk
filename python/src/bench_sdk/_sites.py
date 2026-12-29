"""Which site an address really opens, whether it imitates a known sign-in provider, and whether a
login may happen there. Pure string rules, used by the guard. The TypeScript package has the same
rules (``src/sites.ts``); tests/fixtures/phishing_parity.json holds both to the same answers.
"""
from __future__ import annotations

import re
import unicodedata
from functools import lru_cache
from typing import Sequence
from urllib.parse import unquote

# Sign-in pages trusted when the app names no ``login_hosts``. Exact hosts: anyone can publish a page under sites.google.com.
DEFAULT_LOGIN_HOSTS = (
    "accounts.google.com", "login.microsoftonline.com", "login.microsoft.com", "login.live.com", "github.com",
    "account.apple.com", "appleid.apple.com", "idmsa.apple.com", "signin.aws.amazon.com", "*.signin.aws.amazon.com",
    "www.amazon.com", "www.paypal.com", "www.facebook.com", "www.instagram.com", "www.linkedin.com", "www.dropbox.com",
)
# Name -> the provider's own domains (their subdomains included).
_BRANDS = {
    "google": ("google.com", "googleapis.com", "googleusercontent.com", "withgoogle.com", "goog"),
    "gmail": ("gmail.com", "google.com", "goog"),
    "microsoft": ("microsoft.com", "microsoftonline.com", "live.com", "office.com", "azure.com", "windows.net"),
    "microsoftonline": ("microsoftonline.com", "microsoftonline-p.com"),
    "office365": ("office365.com", "office.com", "microsoft.com"),
    "outlook": ("outlook.com", "office.com", "office365.com", "live.com", "microsoft.com"),
    "apple": ("apple.com", "icloud.com"),
    "icloud": ("icloud.com", "apple.com"),
    "github": ("github.com", "githubusercontent.com"),
    "amazon": ("amazon.com", "amazonaws.com", "aws"),
    "paypal": ("paypal.com",),
    "facebook": ("facebook.com", "meta.com"),
    "instagram": ("instagram.com",),
    "linkedin": ("linkedin.com",),
    "dropbox": ("dropbox.com",),
    "docusign": ("docusign.com", "docusign.net"),
}
_TYPO_BRANDS = {"google", "microsoft", "github", "amazon", "paypal", "facebook", "instagram", "linkedin", "dropbox"}
# Real words and companies one letter away from a name above.
_NOT_TYPOS = {"goggle", "goggles", "goole", "paypay"}
_LOGIN_WORDS = {
    "login", "logon", "signin", "signon", "sign", "accounts", "account", "auth", "oauth", "sso", "verify",
    "verification", "password", "secure", "security", "recovery", "mfa", "2fa", "billing", "console",
}
_CONFUSABLE = str.maketrans({
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ԛ": "q", "ԝ": "w",
    "һ": "h", "ӏ": "l", "к": "k", "м": "m", "т": "t", "в": "b", "н": "h", "ɡ": "g", "ı": "i", "ɩ": "i", "ḷ": "l", "ⅼ": "l", "α": "a", "ο": "o", "ρ": "p",
    "ν": "v", "ι": "i", "κ": "k", "τ": "t", "υ": "u", "ε": "e", "ø": "o", "ł": "l", "đ": "d", "0": "o", "1": "l", "3": "e", "5": "s",
})
_EDGES = re.compile(r"^[\x00-\x20]+|[\x00-\x20]+\Z")
_IPV6 = re.compile(r"^\[([0-9a-f:.]+)\]", re.I | re.A)


def _unpunycode(label: str) -> str:
    if not re.fullmatch(r"xn--[a-z0-9][a-z0-9-]*", label):
        return label
    try:
        return label[4:].encode("ascii").decode("punycode")
    except (UnicodeError, ValueError, OverflowError):
        return label


def site_of(address: str) -> str:
    """The host a browser would open, in one canonical (Unicode) form; "" when the address names no web host."""
    rest = re.sub(r"[\t\r\n]", "", _EDGES.sub("", str(address)[:4096])).replace("\\", "/")
    web = re.match(r"https?:/*", rest, re.I | re.A)
    if web:
        rest = rest[web.end():]
    elif rest.startswith("//"):
        rest = rest.lstrip("/")
    elif re.match(r"[a-z][a-z0-9+.-]*:(?![0-9])", rest, re.I | re.A):
        return ""
    host = re.split(r"[/?#]", rest, maxsplit=1)[0].rpartition("@")[2]
    if host.startswith("["):
        m = _IPV6.match(host)
        return m.group(1).lower() if m else ""
    host = re.sub(r":[0-9]*\Z", "", host)
    if "%" in host:
        if re.search(r"%(?![0-9a-fA-F]{2})", host):
            return ""
        try:
            host = unquote(host, errors="strict")
        except UnicodeDecodeError:
            return ""
    host = unicodedata.normalize("NFKC", host).lower()
    host = re.sub("[\u00ad\u200b-\u200d\u2060\ufeff]", "", host).replace("\u3002", ".").rstrip(".")
    if not host or re.search(r"[\x00-\x20/\\@:?#<>\"']", host):
        return ""
    return ".".join(_unpunycode(label) for label in host.split("."))


def _within(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def in_sites(host: str, sites: Sequence[str]) -> bool:
    """A site list covers a host and its subdomains (the ``allowed_hosts`` rule)."""
    entries = (site_of(re.sub(r"^\*?\.+", "", str(raw).strip())) for raw in sites)
    return bool(host) and any(entry and _within(host, entry) for entry in entries)


def _in_login_hosts(host: str, hosts: Sequence[str]) -> bool:
    """A login list is exact, unless an entry starts with "*."."""
    if not host:
        return False
    for raw in hosts:
        text = str(raw).strip()
        wildcard = text.startswith("*.")
        entry = site_of(text[2:] if wildcard else text)
        if entry and (host.endswith("." + entry) if wildcard else host == entry):
            return True
    return False


def login_allowed(address: str, hosts: Sequence[str] | None) -> bool:
    """Whether a password or code may be entered on the page: a listed host, over https (or on this machine)."""
    host = site_of(address)
    secure = host in ("localhost", "127.0.0.1", "::1") or bool(re.match(r"[\x00-\x20]*https:", address, re.I | re.A))
    return secure and _in_login_hosts(host, DEFAULT_LOGIN_HOSTS if hosts is None else hosts)


def _plain(label: str) -> str:
    text = re.sub("[\u0300-\u036f]", "", unicodedata.normalize("NFKD", label))
    return text.translate(_CONFUSABLE).replace("rn", "m").replace("vv", "w")


def _one_typo(a: str, b: str) -> bool:
    """One letter added, missing, changed or swapped with its neighbour."""
    if a == b or abs(len(a) - len(b)) > 1:
        return False
    i = 0
    while i < len(a) and i < len(b) and a[i] == b[i]:
        i += 1
    if len(a) > len(b):
        return a[i + 1:] == b[i:]
    if len(a) < len(b):
        return a[i:] == b[i + 1:]
    return a[i + 1:] == b[i + 1:] or (a[i:i + 2] == b[i:i + 2][::-1] and a[i + 2:] == b[i + 2:])


def _named(words: list[str], brand: str) -> bool:
    return any(w == brand or (w.startswith(brand) and w[len(brand):] in _LOGIN_WORDS)
               or (w.endswith(brand) and w[:-len(brand)] in _LOGIN_WORDS) for w in words)


@lru_cache(maxsize=4096)
def imitates(host: str) -> str | None:
    """The provider a host imitates ("google" for accounts-google.example), or None. A heuristic."""
    labels = host.split(".")
    if len(labels) < 2:
        return None
    words = [w for w in "-".join(labels[:-1]).split("-") if w]
    plain_words = [w for w in "-".join(_plain(label) for label in labels[:-1]).split("-") if w]
    login_word = any(w in _LOGIN_WORDS for w in words)
    for brand, domains in _BRANDS.items():
        if any(_within(host, domain) for domain in domains):
            continue
        # The provider's own country domains: google.de, amazon.co.uk, google.com.br.
        names = "|".join([brand, *(d[:-4] for d in domains if d.endswith(".com"))])
        if re.search(rf"(?:^|\.)(?:{names})\.(?:[a-z]{{2,3}}|(?:com|co)\.[a-z]{{2}})\Z", host):
            continue
        dotted = ("." + host).replace("-", ".")
        if any("." in domain and "." + domain.replace("-", ".") + "." in dotted for domain in domains):
            return brand
        if _named(words, brand):
            if login_word or brand not in words:
                return brand
            continue
        if _named(plain_words, brand):
            return brand
        if brand in _TYPO_BRANDS and any(w != brand + "s" and w not in _NOT_TYPOS and _one_typo(w, brand) for w in words):
            return brand
    return None


# Text that names a password or one-time-code field.
CREDENTIAL_FIELD = re.compile(
    r"pass(?:wor[dt]|wd|code|phrase)|totp|(?<![a-z])(?:pwd|otp|mfa|2fa)(?![a-z])"
    r"|(?:otp|mfa|2fa|verification|authenticat(?:or|ion))[\s_-]?code"
    r"|one[\s_-]?time[\s_-]?(?:code|pass|pin)|two[\s_-]?factor", re.I | re.A)
