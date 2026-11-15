"""Transactional mail (Resend).

Every letter here is the difference between an account being recoverable or
lost: confirm your address, reset your password, a changed address. Nothing
marketing-shaped belongs in this module.

Failure policy is fail-open, on purpose. A registration that 500s because the
mail provider is down loses a person forever; a registration that succeeds with
an unsent letter loses one letter, and the resend button fixes it. So send()
never raises — it returns False and logs loudly.

Without RESEND_API_KEY the letter is written to the log instead of the network.
That keeps local development working with no account anywhere, and it is also
the honest degradation on prod: before this module existed, reset links went to
the log and Alex passed them on by hand. Losing the key returns to that, rather
than silently swallowing the link.

Blocking urllib on purpose, matching app/poi.py: callers are async and wrap the
call in asyncio.to_thread, so the single worker does not stall.
"""

import html
import json
import logging
import os
import re
import urllib.error
import urllib.request

from . import i18n

log = logging.getLogger("noosphere.mail")

RESEND_URL = "https://api.resend.com/emails"

# Must be a domain verified in Resend, or the provider rejects the send. The
# subdomain is deliberate: mail from noreply@noosphere.live shares reputation
# with nothing else we might send later.
MAIL_FROM = os.environ.get("MAIL_FROM", "Noosphere <noreply@noosphere.live>")

# Where a confused person's reply lands. Without it, answers to an automated
# letter vanish into a mailbox nobody reads.
MAIL_REPLY_TO = os.environ.get("MAIL_REPLY_TO") or None


def enabled() -> bool:
    """Whether letters actually leave the machine. Used by callers that want to
    tell the person 'check your inbox' only when that is true."""
    return bool(os.environ.get("RESEND_API_KEY"))


def send(to: str, subject: str, text: str, html: str | None = None,
         timeout: int = 20) -> bool:
    """Send one letter. True if the provider accepted it.

    Both text and html are sent when html is given: some clients show the
    plain part, and a text alternative measurably helps not landing in spam.
    """
    api_key = os.environ.get("RESEND_API_KEY")
    if not api_key:
        # Not an error worth failing on — see the module docstring. WARNING and
        # not INFO so it is visible in the log of a prod that lost its key.
        # Адрес и текст письма (в нём ссылка с токеном) — только на локальных
        # стендах (DEV_TOOLS=1), где без них не проверить вход. На проде,
        # потерявшем ключ, в журнал идёт одна тема: адрес раскрывает
        # псевдонимного участника, токен открывает его аккаунт (07.11.2026).
        if os.environ.get("DEV_TOOLS") == "1":
            log.warning("MAIL (no RESEND_API_KEY, not sent) to=%s subject=%s\n%s",
                        to, subject, text)
        else:
            log.warning("MAIL (no RESEND_API_KEY, not sent) subject=%s", subject)
        return False

    payload = {
        "from": MAIL_FROM,
        "to": [to],
        "subject": subject,
        "text": text,
    }
    if html:
        payload["html"] = html
    if MAIL_REPLY_TO:
        payload["reply_to"] = [MAIL_REPLY_TO]

    req = urllib.request.Request(
        RESEND_URL,
        data=json.dumps(payload).encode(),
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {api_key}",
            # Обязателен. Перед Resend стоит Cloudflare, и запрос с дефолтным
            # агентом urllib («Python-urllib/3.x») он отбивает своим 403 с кодом
            # 1010 — до Resend такой запрос вообще не доходит. Проверено
            # 2026-08-14: с этим заголовком 200, без него 403 на любой вызов,
            # то есть НИ ОДНО письмо с прода не уходило.
            "user-agent": "noosphere/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            json.loads(resp.read().decode())
        return True
    except urllib.error.HTTPError as e:
        # The body carries the actual reason (unverified domain, bad address),
        # and without it the log says only "400" and debugging is guesswork.
        body = ""
        try:
            body = e.read().decode()[:500]
        except Exception:
            pass
        log.error("MAIL failed to=%s subject=%s http=%s %s",
                  to, subject, e.code, body)
        return False
    except Exception as e:
        log.error("MAIL failed to=%s subject=%s %s: %s",
                  to, subject, type(e).__name__, e)
        return False


# ---- letters -------------------------------------------------------------
#
# Kept as functions rather than templates in files: a link that has to survive
# a template engine is a link that can break silently.
#
# Letters go out in the language of the request that caused them (docs/I18N.md):
# every sentence is a catalog key via i18n.tr(lang, "…"), so a new language is a
# new locales/<code>.json, not a code change. Plain text and HTML are built from
# the same translated paragraphs — one wording, two renderings. The letter to
# the operator (send_balance_request) stays in the source language.

_TAG = re.compile(r"<[^>]+>")
_BUTTON = ('<p><a href="{href}" style="display:inline-block;padding:12px 20px;'
           'background:#1a1a1a;color:#fff;text-decoration:none;border-radius:6px">'
           '{label}</a></p>')


def _fill(text: str, *args) -> str:
    for i, a in enumerate(args):
        text = text.replace("{%d}" % i, str(a))
    return text


def _wrap(lang: str, title: str, body_html: str) -> str:
    """Minimal, table-free HTML. Mail clients mangle modern CSS, so this stays
    deliberately plain — the letter must be legible even when styling is
    stripped entirely."""
    foot = i18n.tr(lang, "Если вы этого не запрашивали — просто не отвечайте на "
                         "письмо, ничего не произойдёт.")
    return f"""<!doctype html>
<html lang="{html.escape(lang)}"><body style="margin:0;padding:24px;background:#f6f6f4;
  font:16px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;
  color:#1a1a1a">
  <div style="max-width:520px;margin:0 auto;background:#fff;padding:28px;
    border-radius:10px">
    <h1 style="margin:0 0 16px;font-size:20px">{title}</h1>
    {body_html}
    <p style="margin-top:28px;color:#777;font-size:13px">{foot}</p>
  </div>
</body></html>"""


def _letter(to: str, lang: str, subject: str, title: str, paras: list[str],
            link: str | None, button: str | None, notes: list[str]) -> bool:
    """paras — до ссылки, notes — после (мелким шрифтом). Тексты уже
    переведены; разметка внутри — только <b>."""
    plain = [_TAG.sub("", p) for p in paras]
    body = "".join(f"<p>{p}</p>" for p in paras)
    if link:
        plain.append(link)
        body += _BUTTON.format(href=link, label=button or link)
    plain += [_TAG.sub("", n) for n in notes]
    small = "<br>".join(notes)
    if link:
        small += ('<br>' if small else '') + \
            f'<span style="word-break:break-all">{link}</span>'
    if small:
        body += f'<p style="color:#777;font-size:14px">{small}</p>'
    return send(to, subject, "\n\n".join(plain), _wrap(lang, title, body))


def send_verification(to: str, link: str, lang: str = "ru") -> bool:
    return _letter(
        to, lang,
        i18n.tr(lang, "Подтвердите адрес — Noosphere"),
        i18n.tr(lang, "Подтвердите адрес"),
        [i18n.tr(lang, "Читать Noosphere можно сразу. Чтобы <b>публиковать и "
                       "голосовать</b>, подтвердите, что адрес ваш.")],
        link, i18n.tr(lang, "Подтвердить адрес"),
        [i18n.tr(lang, "Ссылка действует 48 часов. Если кнопка не работает, откройте:")])


def send_email_change(to: str, link: str, lang: str = "ru") -> bool:
    """Письмо на НОВЫЙ адрес. Смена состоится только после перехода по ссылке:
    иначе опечатка в адресе отрезала бы человека от собственного аккаунта."""
    return _letter(
        to, lang,
        i18n.tr(lang, "Подтвердите новый адрес — Noosphere"),
        i18n.tr(lang, "Новый адрес"),
        [i18n.tr(lang, "Кто-то (надеемся, вы) меняет адрес аккаунта в Noosphere на этот.")],
        link, i18n.tr(lang, "Подтвердить новый адрес"),
        [i18n.tr(lang, "Пока ссылка не открыта, аккаунт остаётся на прежнем адресе. "
                       "Ссылка действует 48 часов.")])


def send_email_change_notice(to: str, new_email: str, lang: str = "ru") -> bool:
    """Письмо на СТАРЫЙ адрес: единственный способ узнать об угоне вовремя.
    Ссылки в нём нет намеренно — сообщение, а не действие."""
    return _letter(
        to, lang,
        i18n.tr(lang, "Запрошена смена адреса — Noosphere"),
        i18n.tr(lang, "Запрошена смена адреса"),
        [_fill(i18n.tr(lang, "С вашего аккаунта запросили смену адреса на <b>{0}</b>."),
               html.escape(new_email)),
         i18n.tr(lang, "Если это вы — подтвердите смену письмом, которое ушло на новый адрес.")],
        None, None,
        [i18n.tr(lang, "Если это не вы, смените пароль: пока новый адрес не "
                       "подтверждён, аккаунт остаётся за этим ящиком.")])


def send_password_reset(to: str, link: str, lang: str = "ru") -> bool:
    return _letter(
        to, lang,
        i18n.tr(lang, "Восстановление доступа — Noosphere"),
        i18n.tr(lang, "Восстановление доступа"),
        [i18n.tr(lang, "Кто-то запросил сброс пароля для этого адреса.")],
        link, i18n.tr(lang, "Задать новый пароль"),
        [i18n.tr(lang, "Ссылка действует 48 часов и сработает один раз.")])


def send_balance_request(to: str, person: dict, profile_link: str) -> bool:
    """Tell Alex someone asked for a starting balance.

    Carries the profile with it rather than just a name: the decision is
    "is this a person or a throwaway", and that is answered by how long they
    have been here and whether they have written anything — not by a login.
    """
    def row(k, v):
        # v приходит от человека (имя, почта) — экранируем: без этого имя
        # «<a href=…>» становилось ссылкой в письме администратору (аудит A6)
        return f"<tr><td style='padding:3px 12px 3px 0;color:#777'>{k}</td>" \
               f"<td style='padding:3px 0'><b>{html.escape(str(v))}</b></td></tr>"

    note = (person.get("note") or "").strip()
    lines = [
        f"логин: {person.get('username')}",
        f"имя: {person.get('name')}",
        f"почта: {person.get('email')} "
        f"({'подтверждена' if person.get('email_verified') else 'НЕ подтверждена'})",
        f"зарегистрирован: {person.get('registered_at')}",
        f"опубликовано узлов: {person.get('nodes_count', 0)}",
        f"PoI диалога: {person.get('dialogue_poi')}",
        f"текущий баланс: ${person.get('balance_usd')}",
    ]
    if note:
        lines.append(f"\nсообщение от него:\n{note}")
    text = ("Запрос стартового баланса в Noosphere.\n\n"
            + "\n".join(lines) + f"\n\nПрофиль: {profile_link}\n")

    body_html = _wrap("ru", "Запрос стартового баланса", f"""
    <table style="border-collapse:collapse;font-size:15px">
      {row('логин', person.get('username'))}
      {row('имя', person.get('name'))}
      {row('почта', person.get('email'))}
      {row('адрес подтверждён',
           'да' if person.get('email_verified') else 'НЕТ')}
      {row('зарегистрирован', person.get('registered_at'))}
      {row('опубликовано узлов', person.get('nodes_count', 0))}
      {row('PoI диалога', person.get('dialogue_poi'))}
      {row('текущий баланс', '$' + str(person.get('balance_usd')))}
    </table>
    {'<p style="margin-top:16px;padding:12px;background:#f6f6f4;border-radius:6px">'
     + html.escape(note).replace(chr(10), '<br>') + '</p>' if note else ''}
    <p style="margin-top:20px"><a href="{html.escape(profile_link, quote=True)}">Открыть профиль</a></p>""")
    return send(to, f"Запрос баланса: {person.get('username')} — Noosphere",
                text, body_html)


def send_already_registered(to: str, reset_link: str, lang: str = "ru") -> bool:
    """Sent when someone tries to register with an address that already has an
    account.

    This letter exists so that registration can answer identically whether or
    not the address is taken. Without it, the 409 'this email is taken' told
    any stranger whether a given person has an account here — on a site about
    political argument, that is not a small leak.
    """
    return _letter(
        to, lang,
        i18n.tr(lang, "У вас уже есть аккаунт — Noosphere"),
        i18n.tr(lang, "У вас уже есть аккаунт"),
        [i18n.tr(lang, "На этот адрес уже зарегистрирован аккаунт, и только что кто-то "
                       "пробовал зарегистрироваться заново. Новый аккаунт <b>создан не был</b>."),
         i18n.tr(lang, "Если это были вы и забыли пароль:")],
        reset_link, i18n.tr(lang, "Задать новый пароль"), [])
