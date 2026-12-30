# explore-api

The service behind https://unofficialeskom.com/explore/. The rest of the site is static and doesn't use it.

1. The page posts a question to `/api/explore`.
2. `server.py` asks Jev about 40 yes/no and multiple-choice questions in one request: which metrics, which period, whether years are compared, and so on. Code works out the possible dates and Jev picks one.
3. Thresholds in `build_spec` turn the answers into a chart specification.
4. The browser draws it from `dashboard-data.json` (`src/lib/explore.ts`). No number comes from the model.

## Spending

`DAILY_USD` (US$0.50) is a hard cap per South African day. Tokens are reserved in SQLite before each call and corrected to the count Jev reports, so parallel requests and restarts can't pass it. A question uses about 3,300 tokens, so the cap is about 3,600 questions a day at $0.042 per million tokens. If the price changes, change `USD_PER_TOKEN`.

Repeated questions are answered from a cache for the rest of the day. One visitor gets 100 questions a day, and nginx allows 20 a minute.

`curl https://unofficialeskom.com/api/explore/status` shows today's spend.

## Develop

```bash
python3 -m unittest              # no key, no requests
python3 evaluate.py              # 62 real questions, about a cent; key in ../.env
KEY_FILE=../.env python3 server.py
```

To add a metric, add it to `METRICS` in both `server.py` and `src/lib/explore.ts`. A test in `explore.test.ts` checks that they match.

## Deploy

It runs on the web server (hh) under systemd. The site deploy doesn't update it:

```bash
scp server.py root@hh:/opt/explore-api/server.py
ssh root@hh systemctl restart explore-api
```

The key is in `/etc/explore-api/key` (root only). `explore-api.service`, `nginx-limit.conf` and `nginx-site.conf` each say where they are installed.
