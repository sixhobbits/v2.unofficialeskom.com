"""Run with: python3 -m unittest -v   (from explore-api/; needs no key and makes no Jev requests)"""

import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import server

TODAY = date(2026, 12, 30)


def answers_for(text, yes=(), maybe=(), **choices):
    """Jev-shaped answers: the named Nouls are yes, the rest are no."""
    out = {}
    for name, question in server.build_questions(text, TODAY).items():
        if question["type"] == "noul":
            out[name] = {"type": "noul", "noul": 0.95 if name in yes else 0.5 if name in maybe else 0.02}
        else:
            options = list(question["criteria"])
            pick = choices.get(name, options[0])
            assert pick in options, f"{pick!r} is not one of {options}"
            out[name] = {"type": "choice", "choice": pick, "probabilities": {o: float(o == pick) for o in options}}
    return out


def spec_for(text, yes=(), maybe=(), **choices):
    return server.build_spec(text, answers_for(text, yes, maybe, **choices), TODAY)


class FakeJev:
    """A local stand-in for the Jev API that says every question is about diesel."""

    def __init__(self, tokens=3000, status=200):
        self.calls, self.tokens, self.status = 0, tokens, status
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                fake.calls += 1
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                text = request["state"]["question"]
                payload = {"answers": answers_for(text, ["metric.diesel"]), "usage": {"input_tokens": fake.tokens}}
                body = json.dumps(payload).encode()
                self.send_response(fake.status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}/"
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Dates(unittest.TestCase):
    def test_may_the_verb_is_not_the_month(self):
        self.assertEqual(server.months_in("what may happen to demand"), [])
        self.assertEqual(server.months_in("May I see demand"), [])
        self.assertEqual(server.months_in("demand in may"), [5])
        self.assertEqual(server.months_in("demand for May 2024"), [5])

    def test_named_months_and_years(self):
        self.assertEqual(server.months_in("June to Aug 2023"), [6, 8])
        self.assertEqual(server.years_in("2019 vs 2023, not 2099 or 1999", TODAY), [2019, 2023])

    def test_seasons(self):
        options = server.period_options("diesel last winter", TODAY)
        self.assertEqual(options["last winter"][:2], (date(2026, 6, 1), date(2026, 8, 31)))
        options = server.period_options("diesel last summer", TODAY)
        self.assertEqual(options["last summer"][:2], (date(2025, 12, 1), date(2026, 2, 28)))
        self.assertEqual(options["this summer"][:2], (date(2026, 12, 1), TODAY))

    def test_periods_never_run_past_today_or_backwards(self):
        for today in (TODAY, date(2027, 1, 1), date(2028, 2, 29), date(2027, 3, 31)):
            for text in ("winter 2026", "since 2014", "summer 2027", "December", "2019 to 2027", "last spring", "x"):
                for name, (start, end, _) in server.period_options(text, today).items():
                    self.assertLessEqual(start, end, name)
                    self.assertLessEqual(end, today, name)


class Specs(unittest.TestCase):
    def test_simple_question(self):
        spec = spec_for("diesel use since 2022", ["metric.diesel", "period_said"], period="since 2022")
        self.assertEqual(spec["metrics"], ["diesel"])
        self.assertEqual(spec["period"], {"from": "2022-01-01", "to": "2026-12-30", "label": "since 2022"})
        self.assertEqual(spec["compareYears"], [])

    def test_period_is_ignored_when_the_question_names_none(self):
        self.assertIsNone(spec_for("diesel use", ["metric.diesel"])["period"])

    def test_comparing_named_years(self):
        spec = spec_for("demand 2019 vs 2025", ["metric.demand", "compare_years", "period_said"], period="only 2019")
        self.assertEqual(spec["compareYears"], [2019, 2025])
        self.assertIsNone(spec["period"])

    def test_comparing_unnamed_years_uses_this_year_and_last(self):
        self.assertEqual(spec_for("demand year on year", ["metric.demand", "compare_years"])["compareYears"], [2025, 2026])

    def test_season_in_one_year_is_a_period_not_a_filter(self):
        spec = spec_for("diesel in winter 2023", ["metric.diesel", "period_said"], period="winter 2023")
        self.assertEqual(spec["months"], [])
        self.assertEqual(spec["period"]["from"], "2023-06-01")

    def test_season_across_years_is_a_filter(self):
        spec = spec_for("diesel every winter since 2020", ["metric.diesel", "every_year", "period_said"], period="since 2020")
        self.assertEqual((spec["months"], spec["monthsLabel"]), ([6, 7, 8], "winter"))
        self.assertEqual(spec["period"]["label"], "since 2020")

    def test_unsure_metrics_are_suggestions(self):
        spec = spec_for("green power", ["metric.wind"], ["metric.hydro"])
        self.assertEqual((spec["metrics"], spec["suggestions"]), (["wind"], ["hydro"]))

    def test_nothing_to_chart(self):
        self.assertEqual(spec_for("best pizza in town")["status"], "no_match")

    def test_unsure_choices_fall_back_to_the_default(self):
        answers = answers_for("diesel", ["metric.diesel"], grain="by year")
        answers["grain"]["probabilities"]["by year"] = 0.4
        self.assertIsNone(server.build_spec("diesel", answers, TODAY)["grain"])


class Spending(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "test.sqlite"
        self.store = server.Store(self.path)
        self.addCleanup(self.store.db.close)

    def explorer(self, jev, **options):
        self.addCleanup(jev.close)
        return server.Explorer(self.store, options.pop("key", "test"), url=jev.url, clock=lambda: TODAY, **options)

    def test_records_the_tokens_jev_reports(self):
        explorer = self.explorer(FakeJev(tokens=3210))
        explorer.ask("diesel", "a")
        self.assertEqual(self.store.tokens(TODAY.isoformat()), 3210)

    def test_repeated_question_is_free(self):
        jev = FakeJev()
        explorer = self.explorer(jev)
        first = explorer.ask("diesel  use", "a")
        self.assertEqual(explorer.ask(" diesel use ", "b"), first)
        self.assertEqual(jev.calls, 1)

    def test_parallel_requests_cannot_pass_the_cap(self):
        jev = FakeJev(tokens=5000)
        explorer = self.explorer(jev, daily_usd=60_000 * server.USD_PER_TOKEN)

        def ask(i):
            try:
                explorer.ask(f"diesel {i}", f"visitor{i}")
                return "ok"
            except server.Refused as refused:
                return refused.code

        with ThreadPoolExecutor(8) as pool:
            results = list(pool.map(ask, range(60)))
        self.assertLessEqual(jev.calls * jev.tokens, 60_000)
        self.assertLessEqual(self.store.tokens(TODAY.isoformat()), 60_000)
        self.assertIn("ok", results)
        self.assertIn("daily_limit", results)

    def test_cap_survives_a_restart_and_resets_the_next_day(self):
        jev = FakeJev(tokens=9000)
        self.explorer(jev, daily_usd=10_000 * server.USD_PER_TOKEN).ask("diesel", "a")
        store = server.Store(self.path)
        self.addCleanup(store.db.close)
        restarted = server.Explorer(store, "test", url=jev.url, clock=lambda: TODAY, daily_usd=10_000 * server.USD_PER_TOKEN)
        with self.assertRaisesRegex(server.Refused, "daily_limit"):
            restarted.ask("coal", "a")
        restarted.clock = lambda: date(2026, 12, 31)
        restarted.ask("coal", "a")
        status = restarted.status()
        self.assertEqual((status["spentUsd"], status["allTimeUsd"], status["allTimeQuestions"]), (0.0004, 0.0008, 2))

    def test_rejected_request_costs_nothing(self):
        explorer = self.explorer(FakeJev(status=529))
        with self.assertRaisesRegex(server.Refused, "busy"):
            explorer.ask("diesel", "a")
        self.assertEqual(self.store.tokens(TODAY.isoformat()), 0)

    def test_unreachable_jev_keeps_the_reservation(self):
        explorer = server.Explorer(self.store, "test", url="http://127.0.0.1:9/", clock=lambda: TODAY)
        with self.assertRaisesRegex(server.Refused, "upstream"):
            explorer.ask("diesel", "a")
        self.assertGreater(self.store.tokens(TODAY.isoformat()), 0)

    def test_one_visitor_cannot_use_it_all(self):
        explorer = self.explorer(FakeJev(), visitor_daily=2)
        explorer.ask("diesel 1", "a")
        explorer.ask("diesel 2", "a")
        with self.assertRaisesRegex(server.Refused, "visitor_limit"):
            explorer.ask("diesel 3", "a")
        explorer.ask("diesel 3", "b")

    def test_no_key_makes_no_call(self):
        jev = FakeJev()
        with self.assertRaisesRegex(server.Refused, "not_configured"):
            self.explorer(jev, key="").ask("diesel", "a")
        self.assertEqual(jev.calls, 0)


class Http(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        jev = FakeJev()
        self.addCleanup(jev.close)
        store = server.Store(Path(directory.name) / "test.sqlite")
        self.addCleanup(store.db.close)
        explorer = server.Explorer(store, "secret-key", url=jev.url, clock=lambda: TODAY)
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(explorer))
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.http.shutdown)
        threading.Thread(target=self.http.serve_forever, args=(0.01,), daemon=True).start()

    def send(self, path, body=None, content_type="application/json"):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.http.server_port}{path}", data=body, headers={"Content-Type": content_type}
        )
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, error.read().decode()

    def test_question_and_status(self):
        status, body = self.send("/api/explore", b'{"question": "diesel"}')
        self.assertEqual((status, json.loads(body)["metrics"]), (200, ["diesel"]))
        self.assertEqual(json.loads(body)["spend"]["allTimeQuestions"], 1)
        status, body = self.send("/api/explore/status")
        self.assertEqual(json.loads(body), {"configured": True, "spentUsd": 0.0001, "allTimeUsd": 0.0001, "allTimeQuestions": 1, "limitUsd": 0.5})
        self.assertNotIn("secret-key", body)

    def test_bad_requests(self):
        for body in (b"", b"nope", b"[]", b"{}", b'{"question": 5}', b'{"question": "  "}', b'{"question": "' + b"x" * 201 + b'"}', b"x" * 5000):
            self.assertEqual(self.send("/api/explore", body)[0], 400, body[:20])
        self.assertEqual(self.send("/api/explore", b'{"question": "diesel"}', "text/plain")[0], 415)
        self.assertEqual(self.send("/api/other", b"{}")[0], 404)


if __name__ == "__main__":
    unittest.main()
