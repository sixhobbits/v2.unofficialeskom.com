#!/usr/bin/env python3
"""Turns a typed question into a chart specification for https://unofficialeskom.com/explore/.

The page sends a question. This service asks Jev one request's worth of yes/no and
multiple-choice questions about it, applies the thresholds below, and returns which
metrics, dates and layout to draw. The browser draws the chart from dashboard-data.json,
so no number on the page comes from a model.

The service exists to keep the API key off the page and to stop spending at a daily cap.
Standard library only. See README.md for running and deploying it.
"""

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from calendar import monthrange
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL = "jev-1.16.0"
JEV_URL = os.environ.get("JEV_URL", "https://api.typesafe.ai/v1/systemone")
PORT = int(os.environ.get("PORT", "8791"))
DB_PATH = os.environ.get("DB_PATH", "explore.sqlite")
DAILY_USD = float(os.environ.get("DAILY_USD", "0.50"))
VISITOR_DAILY = int(os.environ.get("VISITOR_DAILY", "100"))
USD_PER_TOKEN = 0.042 / 1_000_000  # Jev's standard input price; output is free
MAX_QUESTION = 200
MAX_PARALLEL = 8
TIMEOUT_S = 15

SHOW = 0.7  # a Noul above this is a yes
SUGGEST = 0.3  # a metric between this and SHOW is offered as a suggestion
PICK = 0.5  # a Choice below this confidence is ignored, and the page uses its default
MAX_METRICS = 10

SAST = timezone(timedelta(hours=2))
FIRST_DAY = date(2014, 1, 1)  # loadshedding goes back to 2014, everything else to 2017

# What each metric covers. The page has a matching entry for every id (src/lib/explore.ts).
METRICS = {
    "demand": "how much electricity the country as a whole uses: demand, consumption or load",
    "generation": "total electricity generated or produced, from all sources together",
    "capacity": "available capacity: how much power the working plants could supply",
    "headroom": "headroom, spare capacity, surplus or shortfall: capacity minus demand",
    "coal": "coal, coal-fired power stations or thermal power, but not gas turbines or OCGTs",
    "nuclear": "nuclear power or Koeberg",
    "diesel": "diesel, gas turbines, peaker plants or OCGT (open-cycle gas turbines, which burn diesel)",
    "wind": "wind power",
    "solar": "large-scale solar farms or solar PV on the grid",
    "csp": "concentrated solar power (CSP)",
    "other_renewables": "smaller renewable sources such as biomass and landfill gas",
    "hydro": "hydro or hydroelectric power from rivers, not pumped storage",
    "pumped": "pumped storage",
    "imports": "electricity imported from other countries",
    "exports": "electricity exported to other countries",
    "eaf": "EAF, the energy availability factor, or how reliable Eskom's power stations are, or how well Eskom is performing",
    "planned_outages": "planned maintenance outages (PCLF)",
    "unplanned_outages": "breakdowns, faults or unplanned outages (UCLF)",
    "other_outages": "other outages outside Eskom's control (OCLF)",
    "loadshedding": "loadshedding, blackouts or rolling power cuts, and their stages",
    "curtailment": "demand reduction by large customers: interruptible supply or load curtailment",
    "rooftop_solar": "rooftop solar panels on homes and businesses",
    "renewable_capacity": "the installed capacity of wind and solar farms: how many megawatts have been built, not rooftop panels",
    "revenue": "Eskom's revenue, sales income or turnover in rand",
    "profit": "Eskom's net profit or loss in rand",
    "fuel_cost": "what Eskom spends on primary energy or fuel, in rand",
    "staff_cost": "what Eskom spends on employees or salaries, in rand",
}
RENEWABLES = ["wind", "solar", "csp", "other_renewables"]
SOURCES = ["coal", "nuclear", "diesel", "hydro", "pumped", "imports", *RENEWABLES]

# Sent with every question, so that "demand" or "imports" alone is read as electricity.
SEARCH_BOX = "The search box of a website with charts about electricity in South Africa and its power company, Eskom."

MONTHS = [
    "January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December",
]
SEASONS = {
    "summer": [12, 1, 2],
    "autumn": [3, 4, 5],
    "winter": [6, 7, 8],
    "spring": [9, 10, 11],
}


def noul(instructions, yes, no):
    return {"type": "noul", "instructions": instructions, "criteria": {"true": yes, "false": no}}


def choice(instructions, options):
    return {"type": "choice", "instructions": instructions, "criteria": options}


# ---------------------------------------------------------------- dates (code, not Jev)


def month_end(year, month):
    return date(year, month, monthrange(year, month)[1])


def months_back(day, n):
    index = day.year * 12 + day.month - 1 - n
    year, month = divmod(index, 12)
    return date(year, month + 1, min(day.day, monthrange(year, month + 1)[1]))


def years_in(text, today):
    found = {int(y) for y in re.findall(r"\b(20[12]\d)\b", text)}
    return sorted(y for y in found if FIRST_DAY.year <= y <= today.year)


def months_in(text):
    """Month numbers named in the text, in the order written."""
    found = []
    for match in re.finditer(r"[A-Za-z]+", text):
        word = match.group()
        for number, name in enumerate(MONTHS, 1):
            if word.lower() not in (name.lower(), name[:3].lower(), "sept" if number == 9 else ""):
                continue
            # "may" is usually the verb: count it only capitalised mid-sentence or next to a date word.
            if number == 5 and not (
                (word == "May" and match.start() > 0)
                or re.search(r"\b(in|since|during|from|last|this|to)\s+$", text[: match.start()], re.I)
                or re.match(r"\s+20\d\d", text[match.end():])
            ):
                continue
            if number not in found:
                found.append(number)
    return found


def season_in(text):
    for name in SEASONS:
        if re.search(rf"\b{name}s?\b", text, re.I):
            return name
    return None


def season_range(name, year):
    """Summer 2025 runs December 2025 to February 2026."""
    months = SEASONS[name]
    end_year = year + 1 if name == "summer" else year
    return date(year, months[0], 1), month_end(end_year, months[-1])


def period_options(text, today):
    """Every period the question could mean, as {name: (from, to, description)}.

    Jev reads dates as text and doesn't do date arithmetic, so code works out the
    dates and Jev only picks the name that matches the question.
    """
    first_of_month = today.replace(day=1)
    last_month_end = first_of_month - timedelta(days=1)
    options = {}

    def add(name, start, end, description=None):
        start, end = max(start, FIRST_DAY), min(end, today)
        if start <= end:
            options[name] = (start, end, description)

    # What the question names goes first: these are the likeliest answers.
    years = years_in(text, today)
    months = months_in(text)
    season = season_in(text)
    for year in years:
        for month in months:
            add(f"{MONTHS[month - 1]} {year}", date(year, month, 1), month_end(year, month), "Only that month.")
        if len(months) == 2 and months[0] < months[1]:
            add(
                f"{MONTHS[months[0] - 1]} to {MONTHS[months[1] - 1]} {year}",
                date(year, months[0], 1), month_end(year, months[1]),
            )
        if season:
            add(f"{season} {year}", *season_range(season, year), "Only that season.")
    if not years:
        for month in months:
            year = today.year if month <= today.month else today.year - 1
            add(f"{MONTHS[month - 1]} {year}", date(year, month, 1), month_end(year, month), "The most recent one.")
        if season:
            year = today.year
            while season_range(season, year)[1] >= today:
                year -= 1
            add(f"last {season}", *season_range(season, year), "The most recent one that has ended.")
            start, end = season_range(season, year + 1)
            if start <= today:
                add(f"this {season}", start, end, "The one happening now.")
    if len(years) >= 2:
        add(f"{years[0]} to {years[-1]}", date(years[0], 1, 1), date(years[-1], 12, 31), "The whole range, both years included.")
    for year in years:
        add(f"only {year}", date(year, 1, 1), date(year, 12, 31), f"The year {year} by itself.")
        add(f"since {year}", date(year, 1, 1), today, f"From {year} until now.")
        add(f"until {year}", FIRST_DAY, date(year, 12, 31), f"Everything up to {year}.")

    add("all time", FIRST_DAY, today, "The full history, ever, or on record.")
    add("this year", date(today.year, 1, 1), today)
    add("last year", date(today.year - 1, 1, 1), date(today.year - 1, 12, 31), "The previous calendar year.")
    add("this month", first_of_month, today)
    add("last month", last_month_end.replace(day=1), last_month_end)
    add("the last week", today - timedelta(days=7), today, "The past few days, or this week.")
    add("the last 30 days", today - timedelta(days=30), today, "The past month, recently, or lately.")
    add("the last 3 months", months_back(today, 3), today)
    add("the last 6 months", months_back(today, 6), today)
    add("the last 12 months", months_back(today, 12), today, "The past year.")
    add("the last 2 years", months_back(today, 24), today)
    add("the last 3 years", months_back(today, 36), today)
    add("the last 5 years", months_back(today, 60), today, "Recent years, or the past few years.")
    add("the last 10 years", months_back(today, 120), today, "The past decade.")
    return options


# ---------------------------------------------------------------- the request to Jev


def build_questions(text, today):
    questions = {
        "period_said": noul(
            "Does `question` say which time period it is about?",
            "It names a year, month, season or range, or says something like recently, last year, since, ever or all time.",
            "It gives no time period.",
        ),
        "compare_years": noul(
            "Does `question` ask to compare one year with another year?",
            "It puts two or more years side by side, or asks how one year differs from another, or asks for a year-on-year view.",
            "It asks about one period, or a trend over time, without comparing years with each other.",
        ),
        "every_year": noul(
            "Does `question` ask about the same month or season in more than one year?",
            "For example every winter, each June, winters over the years, or June 2023 against June 2024.",
            "It names no month or season, or it is about that month or season in a single year.",
        ),
        "ranking": noul(
            "Does `question` ask which month or year was the highest, lowest, best or worst?",
            "It wants months or years ranked or a top one named, such as the worst month for loadshedding.",
            "It doesn't ask for months or years to be ranked.",
        ),
        "all_sources": noul(
            "Does `question` ask for the whole energy mix?",
            "It asks for generation by source, the energy mix, or where South Africa's power comes from.",
            "It asks about particular sources, or about something other than sources of power.",
        ),
        "all_renewables": noul(
            "Does `question` ask about renewable energy as a group?",
            "It says renewables, renewable energy, green power or clean energy.",
            "It names particular sources such as wind or rooftop solar, or doesn't mention renewables.",
        ),
        "explain": noul(
            "Does `question` ask what an electricity term means?",
            "It asks for a definition or explanation, such as what is EAF.",
            "It asks about data, not about the meaning of a term.",
        ),
        "period": choice(
            "Which time period is `question` about?",
            {name: description for name, (_, _, description) in period_options(text, today).items()},
        ),
        "grain": choice(
            "How does `question` ask for the data to be grouped?",
            {
                "not said": "It doesn't say how to group the data.",
                "by day": "Daily figures, or each day.",
                "by month": "Monthly figures, or each month.",
                "by year": "Yearly or annual figures, or each year.",
            },
        ),
        "value": choice(
            "Which value does `question` ask for?",
            {
                "typical": "The usual level, the average, how much, or how it changed over time.",
                "highest": "The peak, maximum, record, most, or worst case of something that is bad when high.",
                "lowest": "The minimum, least, or lowest point.",
                "latest": "The current or most recent value, such as right now or today.",
            },
        ),
        "chart": choice(
            "Which kind of chart does `question` ask for?",
            {
                "not said": "It names no kind of chart.",
                "line": "A line chart.",
                "bar": "A bar or column chart.",
                "stacked": "A stacked chart, a breakdown, a mix, or shares of a total.",
            },
        ),
    }
    for metric, covers in METRICS.items():
        questions[f"metric.{metric}"] = noul(
            f"Does `question` mention or ask about {covers}?",
            "It names this, alone or next to other things, or can only be answered with data about it.",
            "It names only other things.",
        )
    return questions


def build_spec(text, answers, today):
    """Apply the thresholds to Jev's answers. Every decision about the page is made here."""

    def yes(name):
        return answers[name]["noul"] > SHOW

    def picked(name):
        answer = answers[name]
        return answer["choice"] if answer["probabilities"][answer["choice"]] >= PICK else None

    ranked = sorted(METRICS, key=lambda m: -answers[f"metric.{m}"]["noul"])
    metrics = [m for m in ranked if yes(f"metric.{m}")]
    if yes("all_sources"):
        metrics = SOURCES
    elif yes("all_renewables") and "renewable_capacity" not in metrics:
        metrics = RENEWABLES + [m for m in metrics if m not in RENEWABLES]
    metrics = metrics[:MAX_METRICS]
    suggestions = [m for m in ranked if m not in metrics and answers[f"metric.{m}"]["noul"] >= SUGGEST][:4]
    if not metrics and not suggestions:
        return {"status": "no_match"}

    options = period_options(text, today)
    period = answers["period"]["choice"] if yes("period_said") else None
    start, end, _ = options.get(period, (None, None, None))

    # "Winter" or "June" narrows every year to those months only when the question spans years.
    # For a single year the period itself already covers just those months.
    season = season_in(text)
    months = SEASONS[season] if season else months_in(text)
    if len(months) == 2 and months[0] < months[1] and not season:
        months = list(range(months[0], months[1] + 1))
    across_years = yes("every_year") or yes("compare_years")
    if not across_years:
        months = []

    compare = []
    if yes("compare_years"):
        compare = years_in(text, today)
        if len(compare) < 2:
            compare = sorted({*compare, today.year, today.year - 1})
    if (compare or months) and period and not re.match(r"(all time|since|until|the last|\d{4} to)", period):
        start = end = period = None  # one month or year can't be the window for several years

    return {
        "status": "ok",
        "metrics": metrics,
        "suggestions": suggestions,
        "period": {"from": start.isoformat(), "to": end.isoformat(), "label": period} if start else None,
        "months": months,
        "monthsLabel": season or " and ".join(MONTHS[m - 1] for m in months_in(text)) if months else None,
        "compareYears": compare,
        "grain": {"by day": "day", "by month": "month", "by year": "year"}.get(picked("grain")),
        "value": picked("value") or "typical",
        "chart": {"line": "line", "bar": "bar", "stacked": "stacked"}.get(picked("chart")),
        "ranking": yes("ranking"),
        "explain": yes("explain"),
    }


# ---------------------------------------------------------------- spending cap


class Refused(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


class Store:
    """Today's token count and the answers already paid for, in SQLite so a restart keeps both."""

    def __init__(self, path):
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("CREATE TABLE IF NOT EXISTS spend (day TEXT PRIMARY KEY, tokens INTEGER NOT NULL, requests INTEGER NOT NULL)")
        self.db.execute("CREATE TABLE IF NOT EXISTS answers (key TEXT PRIMARY KEY, day TEXT NOT NULL, spec TEXT NOT NULL)")

    def tokens(self, day):
        with self.lock:
            row = self.db.execute("SELECT tokens FROM spend WHERE day = ?", (day,)).fetchone()
        return row[0] if row else 0

    def totals(self):
        with self.lock:
            return self.db.execute("SELECT COALESCE(SUM(tokens), 0), COALESCE(SUM(requests), 0) FROM spend").fetchone()

    def reserve(self, day, tokens, limit):
        """Count the tokens before the call, so parallel calls can't pass the cap together."""
        with self.lock:
            row = self.db.execute("SELECT tokens FROM spend WHERE day = ?", (day,)).fetchone()
            if (row[0] if row else 0) + tokens > limit:
                return False
            self.db.execute(
                "INSERT INTO spend VALUES (?, ?, 1) ON CONFLICT(day) DO UPDATE SET tokens = tokens + excluded.tokens, requests = requests + 1",
                (day, tokens),
            )
            return True

    def settle(self, day, reserved, used):
        with self.lock:
            self.db.execute("UPDATE spend SET tokens = tokens + ? WHERE day = ?", (used - reserved, day))

    def cached(self, key):
        with self.lock:
            row = self.db.execute("SELECT spec FROM answers WHERE key = ?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def save(self, key, day, spec):
        with self.lock:
            # Specs contain dates worked out from today, so yesterday's are no use.
            self.db.execute("DELETE FROM answers WHERE day != ?", (day,))
            self.db.execute("INSERT OR REPLACE INTO answers VALUES (?, ?, ?)", (key, day, json.dumps(spec)))


class Explorer:
    def __init__(self, store, key, url=JEV_URL, daily_usd=DAILY_USD, visitor_daily=VISITOR_DAILY, clock=None):
        self.store, self.key, self.url = store, key, url
        self.limit = int(daily_usd / USD_PER_TOKEN)
        self.visitor_daily = visitor_daily
        self.clock = clock or (lambda: datetime.now(SAST).date())
        self.slots = threading.BoundedSemaphore(MAX_PARALLEL)
        self.visitors, self.visitors_day, self.visitors_lock = Counter(), None, threading.Lock()

    def count_visitor(self, visitor, day):
        with self.visitors_lock:
            if self.visitors_day != day:
                self.visitors.clear()
                self.visitors_day = day
            if self.visitors[visitor] >= self.visitor_daily:
                raise Refused(429, "visitor_limit")
            self.visitors[visitor] += 1

    def ask(self, text, visitor):
        text = " ".join(text.split())
        if not text or len(text) > MAX_QUESTION:
            raise Refused(400, "bad_question")
        today = self.clock()
        day = today.isoformat()
        questions = build_questions(text, today)
        body = json.dumps({"model": MODEL, "state": {"typed_into": SEARCH_BOX, "question": text}, "questions": questions}).encode()
        cache_key = hashlib.sha256(body).hexdigest()  # changes with the questions, the model and the date
        spec = self.store.cached(cache_key)
        if spec:
            return spec
        if not self.key:
            raise Refused(503, "not_configured")
        self.count_visitor(visitor, day)
        if not self.slots.acquire(blocking=False):
            raise Refused(503, "busy")
        try:
            answers = self.call(body, day)
        finally:
            self.slots.release()
        spec = build_spec(text, answers, today)
        self.store.save(cache_key, day, spec)
        return spec

    def call(self, body, day):
        reserved = len(body) // 2  # about twice the real count: English JSON is 4 or more bytes per token
        if not self.store.reserve(day, reserved, self.limit):
            raise Refused(429, "daily_limit")
        request = urllib.request.Request(
            self.url,
            data=body,
            headers={
                "Authorization": f"Bearer {self.key}",
                "Content-Type": "application/json",
                "User-Agent": "explore-api/1.0",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
                result = json.load(response)
            answers, used = result["answers"], result["usage"]["input_tokens"]
        except urllib.error.HTTPError as error:
            self.store.settle(day, reserved, 0)  # Jev rejected the request, so it wasn't billed
            print(f"jev error {error.code}: {error.read(300)!r}", flush=True)
            raise Refused(503, "busy" if error.code in (429, 529) else "upstream") from error
        except (OSError, ValueError, KeyError) as error:
            # No usable reply. It may have been billed, so the reservation stays counted.
            print(f"jev unreachable: {error!r}", flush=True)
            raise Refused(503, "upstream") from error
        self.store.settle(day, reserved, used)
        return answers

    def status(self):
        used = self.store.tokens(self.clock().isoformat())
        tokens, requests = self.store.totals()
        return {
            "configured": bool(self.key),
            "spentUsd": round(used * USD_PER_TOKEN, 4),
            "allTimeUsd": round(tokens * USD_PER_TOKEN, 4),
            "allTimeQuestions": requests,
            "limitUsd": round(self.limit * USD_PER_TOKEN, 4),
        }


# ---------------------------------------------------------------- HTTP


def make_handler(explorer):
    class Handler(BaseHTTPRequestHandler):
        timeout = 20

        def reply(self, status, payload):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/api/explore/status":
                self.reply(200, explorer.status())
            else:
                self.reply(404, {"error": "not_found"})

        def do_POST(self):
            if self.path != "/api/explore":
                return self.reply(404, {"error": "not_found"})
            # A JSON content type makes browsers block other sites from using this endpoint.
            if self.headers.get_content_type() != "application/json":
                return self.reply(415, {"error": "bad_question"})
            started = time.monotonic()
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if not 0 < length <= 4096:
                    raise Refused(400, "bad_question")
                try:
                    text = json.loads(self.rfile.read(length))["question"]
                except (ValueError, KeyError, TypeError) as error:
                    raise Refused(400, "bad_question") from error
                if not isinstance(text, str):
                    raise Refused(400, "bad_question")
                spec = explorer.ask(text, self.headers.get("X-Real-IP", "local"))
                self.reply(200, {**spec, "spend": explorer.status()})
                outcome = spec["status"]
            except Refused as refused:
                self.reply(refused.status, {"error": refused.code})
                outcome = refused.code
            # The question itself is never logged.
            print(f"ask {outcome} {(time.monotonic() - started) * 1000:.0f}ms", flush=True)

        def log_message(self, *args):
            pass

    return Handler


def read_key():
    """The key file holds TYPESAFE_API_KEY=... (systemd passes it as a credential; see explore-api.service)."""
    directory = os.environ.get("CREDENTIALS_DIRECTORY")
    path = os.path.join(directory, "typesafe_api_key") if directory else os.environ.get("KEY_FILE")
    if not path:
        return ""
    with open(path) as file:
        return file.read().strip().removeprefix("TYPESAFE_API_KEY=").strip("\"'")


if __name__ == "__main__":
    explorer = Explorer(Store(DB_PATH), read_key())
    print(f"listening on 127.0.0.1:{PORT}, {explorer.status()}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), make_handler(explorer)).serve_forever()
