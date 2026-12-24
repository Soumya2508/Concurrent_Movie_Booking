"""
J — BOOKING / LAB PARITY  (requirement 3, final item)

Proves the Simulation Lab exercises the SAME application use cases as Normal Booking
Mode, by recording real network traffic from both and comparing the booking-related
endpoints each one touches.

A lab that reaches past the public API — its own shortcut to create a booking — would
demonstrate nothing about the real system. The only endpoints the lab may use that
Booking does not are /api/lab/* controls (chaos, reconcile, reset, invariants), and
those never create or confirm a reservation.

Run:  python3 -I tests/ui/parity.py
"""
import asyncio, re, sys
from playwright.async_api import async_playwright

BASE = "http://localhost:3000"
# Endpoints that create or change a reservation. These must match between the two modes.
BOOKING_RE = re.compile(r"^/api/(shows|holds)")

def norm(path: str) -> str:
    """Collapse ids so /api/holds/<uuid>/pay compares equal across runs."""
    path = path.split("?")[0]
    path = re.sub(r"/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "/:id", path)
    return path

async def record(page, action):
    seen = set()
    def on_req(r):
        if r.url.startswith(BASE):
            seen.add(f"{r.method} {norm(r.url[len(BASE):])}")
    page.on("request", on_req)
    await action()
    page.remove_listener("request", on_req)
    return seen

async def main():
    passed = failed = 0
    def ok(name, cond, detail=""):
        nonlocal passed, failed
        print(f"  {'PASS' if cond else 'FAIL'}  {name:<56} {detail}")
        if cond: passed += 1
        else: failed += 1

    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path="/usr/bin/google-chrome",
                                    args=["--no-sandbox", "--disable-dev-shm-usage"])
        pg = await b.new_page(viewport={"width": 1500, "height": 1300})
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        await pg.goto(BASE, wait_until="networkidle")

        # ── Normal Booking Mode: pick a seat, hold, pay ───────────────────────
        async def normal_booking():
            await pg.get_by_role("button", name="Booking").click()
            await pg.wait_for_timeout(600)
            await pg.locator(".seat.AVAILABLE, .seat:not(.BOOKED):not(.HELD)").first.click()
            await pg.get_by_role("button", name=re.compile("^Hold ")).click()
            await pg.wait_for_timeout(1200)
            await pg.get_by_role("button", name=re.compile("^Pay ")).click()
            await pg.wait_for_timeout(2500)
        booking_calls = await record(pg, normal_booking)
        confirmed = await pg.locator("text=CONFIRMED").count()
        ok("Normal Booking Mode completes a booking", confirmed > 0,
           f"CONFIRMED badge rendered: {confirmed > 0}")

        # ── Simulation Lab: the duplicate-payments scenario books through the same path ──
        async def lab_scenario():
            await pg.get_by_role("button", name="Simulation Lab").click()
            await pg.wait_for_timeout(600)
            await pg.locator(".scenario", has_text="Duplicate payments").click()
            for _ in range(60):
                await pg.wait_for_timeout(500)
                if await pg.locator(".scenario.busy").count() == 0:
                    break
        lab_calls = await record(pg, lab_scenario)
        lab_ok = await pg.locator(".scenario.done", has_text="Duplicate payments").count()
        ok("Lab scenario completes against the real backend", lab_ok > 0)

        bk = {c for c in booking_calls if BOOKING_RE.match(c.split(" ", 1)[1])}
        lb = {c for c in lab_calls     if BOOKING_RE.match(c.split(" ", 1)[1])}

        print(f"\n    Booking mode  : {sorted(bk)}")
        print(f"    Lab scenario  : {sorted(lb)}\n")

        # Every booking endpoint the lab touches must be one Booking mode also uses.
        extra = lb - bk
        ok("the lab uses no booking endpoint of its own", not extra,
           f"lab-only booking endpoints: {sorted(extra) or 'none'}")

        core = {"POST /api/holds", "POST /api/holds/:id/pay"}
        ok("both modes create holds and pay through the same endpoints",
           core <= bk and core <= lb,
           f"shared: {sorted(core & bk & lb)}")

        # Whatever else the lab calls must be lab CONTROL endpoints only.
        non_booking = {c for c in lab_calls if not BOOKING_RE.match(c.split(" ", 1)[1])}
        offenders = {c for c in non_booking
                     if not c.split(" ", 1)[1].startswith(("/api/lab/", "/health", "/assets/", "/"))
                     or c.split(" ", 1)[1].startswith("/api/") and not c.split(" ", 1)[1].startswith("/api/lab/")}
        ok("the lab's extra calls are lab controls only", not offenders,
           f"offenders: {sorted(offenders) or 'none'}")

        ok("no page errors in either mode", not errors, errors[:2] or "none")
        await b.close()

    print(f"\n  {passed} passed, {failed} failed\n")
    sys.exit(1 if failed else 0)

asyncio.run(main())
