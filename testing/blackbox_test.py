"""
SignCheck black box tests.

These tests treat SignCheck as a black box. They only send inputs to the app (through its web API)
and check the outputs, without looking at how the code works inside. Every test here matches a test
case with the same ID in SignCheck_Test_Cases.docx.

The script starts its own copy of the SignCheck server, with an empty data folder in a temporary
directory, so the accounts and attempts in your real data folder are never touched.

How to run it (from the SignCheck project folder):
    python testing/blackbox_test.py

Needs Node.js 22.22 or newer and Python 3.9 or newer. Only Python's standard library is used.
The results are printed and also saved to testing/blackbox_results.csv.
"""

import csv
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESULTS_FILE = os.path.join(PROJECT, "testing", "blackbox_results.csv")
CURRENT_SCORING = "landmark-trajectory-v6-dtw"
TEST_PASSWORD = "Practice123"  # password used for the test accounts (only ever exists on the test server)


# ---------------------------------------------------------------- test server and client


def free_port():
    # Ask the computer for a port nobody is using, so the test server never clashes with the real one
    with socket.socket() as probe:
        probe.bind(("localhost", 0))
        return probe.getsockname()[1]


class TestServer:
    """A separate copy of the SignCheck server that keeps its data in a temporary folder."""

    def __init__(self):
        self.folder = tempfile.mkdtemp(prefix="signcheck-test-")
        # Copy the server code, the sign list and the reference recordings into the temporary folder
        shutil.copytree(os.path.join(PROJECT, "server"), os.path.join(self.folder, "server"))
        os.makedirs(os.path.join(self.folder, "data", "processed"))
        shutil.copy(os.path.join(PROJECT, "data", "signs.json"), os.path.join(self.folder, "data"))
        shutil.copy(os.path.join(PROJECT, "data", "processed", "starter.jsonl"), os.path.join(self.folder, "data", "processed"))
        self.port = free_port()
        self.process = None

    def start(self):
        self.process = subprocess.Popen(["node", "server/index.js"], cwd=self.folder, env={**os.environ, "PORT": str(self.port)}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # Wait until the server answers its health check
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                urllib.request.urlopen(f"http://localhost:{self.port}/api/health", timeout=1)
                return
            except (urllib.error.URLError, ConnectionError):
                time.sleep(0.2)
        raise RuntimeError("The test server did not start. Check that Node.js 22.22 or newer is installed.")

    def stop(self):
        self.process.terminate()
        self.process.wait(timeout=10)

    def restart(self):
        self.stop()
        self.start()

    def file(self, *parts):
        return os.path.join(self.folder, "data", *parts)

    def remove(self):
        shutil.rmtree(self.folder, ignore_errors=True)


class Client:
    """Acts like one person's browser: remembers their sign-in cookie between requests."""

    def __init__(self, server):
        self.base = f"http://localhost:{server.port}"
        self.cookie = None
        self.last_ms = 0

    def call(self, method, path, body=None):
        headers = {"Content-Type": "application/json"} if body is not None else {}
        if self.cookie:
            headers["Cookie"] = self.cookie
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        started = time.perf_counter()
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                status, raw, reply_headers = response.status, response.read(), response.headers
        except urllib.error.HTTPError as error:
            status, raw, reply_headers = error.code, error.read(), error.headers
        self.last_ms = round((time.perf_counter() - started) * 1000)
        # Keep (or clear) the sign-in cookie, the way a browser would
        set_cookie = reply_headers.get("Set-Cookie")
        if set_cookie:
            pair = set_cookie.split(";")[0]
            self.cookie = None if pair.endswith("=") else pair
        try:
            return status, json.loads(raw or b"{}")
        except ValueError:
            return status, {}

    def upload(self, path, data, content_type):
        # Sends a file as raw bytes (used for reference videos)
        request = urllib.request.Request(self.base + path, data=data, method="PUT", headers={"Content-Type": content_type, "Cookie": self.cookie or ""})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.status, json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b"{}")


def sign_up(server, username, email="", name="Test Learner", password=TEST_PASSWORD, confirm=None):
    client = Client(server)
    status, data = client.call("POST", "/api/auth/signup", {"name": name, "username": username, "email": email, "password": password, "confirmPassword": password if confirm is None else confirm})
    return client, status, data


def analyse(client, sign_id, frames):
    return client.call("POST", "/api/analyze", {"signId": sign_id, "sequence": {"frames": frames}})


def practise_and_save(client, sign_id, frames):
    # Does an attempt the same way the app does: score it first, then save it with the receipt the analysis gives back
    status, result = analyse(client, sign_id, frames)
    if status != 200:
        return status, result
    return client.call("POST", "/api/attempts", {"receiptId": result["receiptId"]})


def sign_in(server, username, password=TEST_PASSWORD):
    client = Client(server)
    status, data = client.call("POST", "/api/auth/login", {"username": username, "password": password})
    return client, status, data


# ---------------------------------------------------------------- reference recordings used as test input


def load_recordings():
    with open(os.path.join(PROJECT, "data", "processed", "starter.jsonl"), encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def hand_frames(recording):
    return [frame for frame in recording["frames"] if any(frame["left_handMask"]) or any(frame["right_handMask"])]


def ranked(recordings, label):
    # Recordings of one sign, most complete first (the same order the app uses)
    return sorted([r for r in recordings if r["sign"] == label], key=lambda r: len(hand_frames(r)), reverse=True)


def swap_hands(frame):
    return {**frame, "left_hand": frame["right_hand"], "right_hand": frame["left_hand"], "left_handMask": frame["right_handMask"], "right_handMask": frame["left_handMask"]}


POSE_PAIRS = [(1, 4), (2, 5), (3, 6), (7, 8), (9, 10), (11, 12), (13, 14), (15, 16), (17, 18), (19, 20), (21, 22), (23, 24), (25, 26), (27, 28), (29, 30), (31, 32)]


def mirror(frames):
    # The same signing as a mirror image, as if someone used their other hand
    shoulders = [f["pose"][12] for f in frames if f["pose"][12]]
    middle = sum(s[0] for s in shoulders) / len(shoulders) / 2
    reflect = lambda p: p and [2 * middle - p[0], p[1], p[2]]
    result = []
    for frame in frames:
        swapped = swap_hands(frame)
        pose = [reflect(p) for p in frame["pose"]]
        mask = list(frame["poseMask"])
        for a, b in POSE_PAIRS:
            pose[a], pose[b] = pose[b], pose[a]
            mask[a], mask[b] = mask[b], mask[a]
        origin = pose[11] or [0, 0, 0]
        recentre = lambda p: p and [p[i] - origin[i] for i in range(3)]
        result.append({**swapped, "left_hand": [recentre(reflect(p)) for p in swapped["left_hand"]], "right_hand": [recentre(reflect(p)) for p in swapped["right_hand"]], "pose": [recentre(p) for p in pose], "poseMask": mask})
    return result


def without_hands(frames):
    empty = [None] * 21
    return [{**f, "left_hand": empty, "right_hand": empty, "left_handMask": [False] * 21, "right_handMask": [False] * 21} for f in frames]


# ---------------------------------------------------------------- test cases

CASES = []


def case(test_id, requirement, technique, item, inputs, steps, expected, web_page=False):
    """Registers a test case. Automated cases return (actual result, passed)."""

    def register(function):
        CASES.append({"id": test_id, "requirement": requirement, "technique": technique, "item": item, "inputs": inputs, "steps": steps, "expected": expected, "web_page": web_page, "run": function})
        return function

    return register


def web_page_case(test_id, requirement, technique, item, inputs, steps, expected):
    # Cases that need a person on the web page (a camera, DevTools or another browser) are tested there; they are listed here so the results file is complete
    case(test_id, requirement, technique, item, inputs, steps, expected, web_page=True)(None)


USERNAME_MESSAGE = "Usernames must be 3–20 letters or numbers."
PASSWORD_MESSAGE = "Use 8–128 characters with at least one letter and one number."


def signup_result(status, data):
    return f"Status {status}: {data['error']}" if "error" in data else f"Status {status}: account created and signed in as @{data['user']['username']}"


# Sign up (equivalence partitioning and boundary values)

@case("TC-01", "FR-1", "Equivalence partitioning (valid)", "Sign up", "Name: Alex Tan; Username: alextan01; Email: Alex@Example.com; Password and confirm: Practice123", "Open Create an account, fill in all fields, click Create account", "Account created and signed in; email saved in lower case (alex@example.com)")
def tc01(ctx):
    client, status, data = sign_up(ctx["server"], "alextan01", "Alex@Example.com", "Alex Tan")
    ctx["alex"] = client
    me_status, me = client.call("GET", "/api/auth/me")
    return f"{signup_result(status, data)}; email saved as {me.get('user', {}).get('email')}", status == 201 and me_status == 200 and me["user"]["email"] == "alex@example.com"


@case("TC-02", "FR-1", "Equivalence partitioning (valid, optional field empty)", "Sign up without email", "Username: noemail01; Email: (blank); Password: Practice123", "Sign up with the email field left empty", "Account created and signed in")
def tc02(ctx):
    _, status, data = sign_up(ctx["server"], "noemail01")
    return signup_result(status, data), status == 201


@case("TC-03", "FR-1", "Boundary value (below minimum)", "Username length", "Username: ab (2 characters)", "Sign up with a 2-character username", f"Rejected with \"{USERNAME_MESSAGE}\"")
def tc03(ctx):
    _, status, data = sign_up(ctx["server"], "ab")
    return signup_result(status, data), status == 400 and data.get("error") == USERNAME_MESSAGE


@case("TC-04", "FR-1", "Boundary value (minimum)", "Username length", "Username: abc (3 characters)", "Sign up with a 3-character username", "Account created")
def tc04(ctx):
    _, status, data = sign_up(ctx["server"], "abc")
    return signup_result(status, data), status == 201


@case("TC-05", "FR-1", "Boundary value (maximum)", "Username length", "Username: abcdefghijklmnopqrst (20 characters)", "Sign up with a 20-character username", "Account created")
def tc05(ctx):
    _, status, data = sign_up(ctx["server"], "abcdefghijklmnopqrst")
    return signup_result(status, data), status == 201


@case("TC-06", "FR-1", "Boundary value (above maximum)", "Username length", "Username: abcdefghijklmnopqrstu (21 characters)", "Sign up with a 21-character username", f"Rejected with \"{USERNAME_MESSAGE}\"")
def tc06(ctx):
    _, status, data = sign_up(ctx["server"], "abcdefghijklmnopqrstu")
    return signup_result(status, data), status == 400 and data.get("error") == USERNAME_MESSAGE


@case("TC-07", "FR-1", "Equivalence partitioning (invalid characters)", "Username characters", "Username: alex_01", "Sign up with an underscore in the username", f"Rejected with \"{USERNAME_MESSAGE}\"")
def tc07(ctx):
    _, status, data = sign_up(ctx["server"], "alex_01")
    return signup_result(status, data), status == 400 and data.get("error") == USERNAME_MESSAGE


@case("TC-08", "FR-1, NFR-9", "Boundary value (below minimum)", "Password length", "Password: Abcdef1 (7 characters)", "Sign up with a 7-character password", f"Rejected with \"{PASSWORD_MESSAGE}\"")
def tc08(ctx):
    _, status, data = sign_up(ctx["server"], "pwseven", password="Abcdef1")
    return signup_result(status, data), status == 400 and data.get("error") == PASSWORD_MESSAGE


@case("TC-09", "FR-1", "Boundary value (minimum)", "Password length", "Password: Abcdefg1 (8 characters)", "Sign up with an 8-character password", "Account created")
def tc09(ctx):
    _, status, data = sign_up(ctx["server"], "pweight", password="Abcdefg1")
    return signup_result(status, data), status == 201


@case("TC-10", "FR-1", "Equivalence partitioning (invalid, no number)", "Password content", "Password: abcdefgh", "Sign up with a password that has no number", f"Rejected with \"{PASSWORD_MESSAGE}\"")
def tc10(ctx):
    _, status, data = sign_up(ctx["server"], "pwnonumber", password="abcdefgh")
    return signup_result(status, data), status == 400 and data.get("error") == PASSWORD_MESSAGE


@case("TC-11", "FR-1", "Equivalence partitioning (invalid)", "Confirm password", "Password: Practice123; Confirm: Practice124", "Sign up with two different passwords", "Rejected with \"The two passwords do not match.\"")
def tc11(ctx):
    _, status, data = sign_up(ctx["server"], "mismatch1", confirm="Practice124")
    return signup_result(status, data), status == 400 and data.get("error") == "The two passwords do not match."


@case("TC-12", "FR-1", "Equivalence partitioning (invalid, duplicate)", "Unique username", "Username: ALEXTAN01 (alextan01 already exists)", "Sign up again with an existing username in capitals", "Rejected with \"That username is already taken.\"")
def tc12(ctx):
    _, status, data = sign_up(ctx["server"], "ALEXTAN01")
    return signup_result(status, data), status == 409 and data.get("error") == "That username is already taken."


@case("TC-13", "FR-1", "Equivalence partitioning (invalid format)", "Email format", "Email: alex.example.com", "Sign up with an email that has no @", "Rejected with \"Enter a valid email address, or leave it blank.\"")
def tc13(ctx):
    _, status, data = sign_up(ctx["server"], "bademail1", "alex.example.com")
    return signup_result(status, data), status == 400 and data.get("error") == "Enter a valid email address, or leave it blank."


# Sign in and sessions (decision table and state machine)

LOGIN_ERROR = "Incorrect username or password."


@case("TC-14", "FR-2", "Decision table (valid username, valid password)", "Sign in", "Username: alextan01; Password: Practice123", "Enter the details on the sign-in page and click Sign in", "Signed in and taken to the Practice page")
def tc14(ctx):
    client, status, data = sign_in(ctx["server"], "alextan01")
    ctx["alex"] = client
    return f"Status {status}: signed in as @{data.get('user', {}).get('username')}", status == 200


@case("TC-15", "FR-2", "Decision table (valid username, wrong password)", "Sign in", "Username: alextan01; Password: Wrong12345", "Sign in with the wrong password", f"Rejected with \"{LOGIN_ERROR}\"")
def tc15(ctx):
    _, status, data = sign_in(ctx["server"], "alextan01", "Wrong12345")
    return f"Status {status}: {data.get('error')}", status == 401 and data.get("error") == LOGIN_ERROR


@case("TC-16", "FR-2", "Decision table (unknown username)", "Sign in", "Username: nobody123; Password: Practice123", "Sign in with a username that does not exist", f"Rejected with the same message \"{LOGIN_ERROR}\" (does not reveal which part was wrong)")
def tc16(ctx):
    _, status, data = sign_in(ctx["server"], "nobody123")
    return f"Status {status}: {data.get('error')}", status == 401 and data.get("error") == LOGIN_ERROR


@case("TC-17", "FR-2, NFR-10", "State machine (signed out state)", "Protected pages", "No sign-in", "While signed out, request the practice history", "Refused with \"Please sign in to continue.\" and sent to the sign-in page")
def tc17(ctx):
    status, data = Client(ctx["server"]).call("GET", "/api/attempts")
    return f"Status {status}: {data.get('error')}", status == 401 and data.get("error") == "Please sign in to continue."


@case("TC-18", "FR-2", "State machine (signed in to signed out)", "Log out", "Signed in as alextan01", "Click Log out, then try to open a protected page", "After logging out the session no longer works")
def tc18(ctx):
    client, _, _ = sign_in(ctx["server"], "alextan01")
    before, _ = client.call("GET", "/api/auth/me")
    old_cookie = client.cookie
    out_status, _ = client.call("POST", "/api/auth/logout", {})
    client.cookie = old_cookie  # reuse the old session on purpose
    after, _ = client.call("GET", "/api/auth/me")
    return f"Before log out: status {before}; log out: status {out_status}; old session after log out: status {after}", before == 200 and out_status == 200 and after == 401


@case("TC-19", "NFR-6", "State machine (signed in, server restarted)", "Stay signed in", "Signed in as alextan01", "Sign in, restart the server, then open the app again", "Still signed in, and saved data is still there")
def tc19(ctx):
    client, _, _ = sign_in(ctx["server"], "alextan01")
    ctx["server"].restart()
    status, data = client.call("GET", "/api/auth/me")
    return f"Status {status} after restart: still signed in as @{data.get('user', {}).get('username')}", status == 200


# Profile, password change and password reset

@case("TC-20", "FR-3", "Equivalence partitioning (valid)", "Edit profile", "Name: Alex Tan Wei; Email: alex.tan@example.com; (username sent as hacked)", "Open Edit profile, change name and email, click Save details", "Name and email saved; username stays alextan01")
def tc20(ctx):
    client, _, _ = sign_in(ctx["server"], "alextan01")
    status, data = client.call("POST", "/api/account/profile", {"name": "Alex Tan Wei", "email": "alex.tan@example.com", "username": "hacked"})
    user = data.get("user", {})
    return f"Status {status}: name {user.get('name')}, email {user.get('email')}, username {user.get('username')}", status == 200 and user.get("name") == "Alex Tan Wei" and user.get("username") == "alextan01"


@case("TC-21", "FR-3", "Equivalence partitioning (invalid)", "Change password", "Current password: Wrong12345; New: NewPass123", "Try to change the password with the wrong current password", "Rejected with \"Your current password is not correct.\"")
def tc21(ctx):
    client, _, _ = sign_in(ctx["server"], "alextan01")
    status, data = client.call("POST", "/api/account/password", {"currentPassword": "Wrong12345", "newPassword": "NewPass123", "confirmPassword": "NewPass123"})
    return f"Status {status}: {data.get('error')}", status == 400 and data.get("error") == "Your current password is not correct."


@case("TC-22", "FR-3", "Equivalence partitioning (valid)", "Change password", "Current: Practice123; New and confirm: NewPass123", "Sign in on two devices, change the password on one", "Password changed; the other device is signed out; the new password works")
def tc22(ctx):
    phone, _, _ = sign_in(ctx["server"], "alextan01")
    laptop, _, _ = sign_in(ctx["server"], "alextan01")
    status, _ = laptop.call("POST", "/api/account/password", {"currentPassword": TEST_PASSWORD, "newPassword": "NewPass123", "confirmPassword": "NewPass123"})
    phone_status, _ = phone.call("GET", "/api/auth/me")
    _, login_status, _ = sign_in(ctx["server"], "alextan01", "NewPass123")
    return f"Change: status {status}; other device: status {phone_status} (signed out); sign in with new password: status {login_status}", status == 200 and phone_status == 401 and login_status == 200


@case("TC-23", "FR-37", "State machine (reset link: unused, used)", "Forgot password", "Username: alextan01 (has an email); new password ResetPass123", "Click Forgot password, open the link from the Terminal outbox, set a new password, then open the same link again", "Link appears in the outbox; new password works; using the link a second time is refused")
def tc23(ctx):
    status, _ = Client(ctx["server"]).call("POST", "/api/auth/forgot", {"identifier": "alextan01"})
    with open(ctx["server"].file("outbox.log"), encoding="utf-8") as handle:
        text = json.loads(handle.read().strip().splitlines()[-1])["text"]
    token = text.split("token=")[1].split()[0]
    reset_status, _ = Client(ctx["server"]).call("POST", "/api/auth/reset", {"token": token, "password": "ResetPass123", "confirmPassword": "ResetPass123"})
    _, login_status, _ = sign_in(ctx["server"], "alextan01", "ResetPass123")
    reuse_status, reuse = Client(ctx["server"]).call("POST", "/api/auth/reset", {"token": token, "password": "Another123", "confirmPassword": "Another123"})
    return f"Request: status {status}, link found in outbox; reset: status {reset_status}; sign in with new password: status {login_status}; same link again: status {reuse_status} ({reuse.get('error')})", status == 200 and reset_status == 200 and login_status == 200 and reuse_status == 400


@case("TC-24", "NFR-9", "Equivalence partitioning", "Password storage", "Two accounts (pwsame1, pwsame2) with the same password Practice123", "Create both accounts, then look at the users table in the database", "No plain-text passwords stored; each password has its own salt, so the two hashes are different")
def tc24(ctx):
    sign_up(ctx["server"], "pwsame1")
    sign_up(ctx["server"], "pwsame2")
    with sqlite3.connect(ctx["server"].file("signcheck.db")) as db:
        rows = db.execute("SELECT username, password_salt, password_hash FROM users WHERE username IN ('pwsame1', 'pwsame2')").fetchall()
        plain = db.execute("SELECT COUNT(*) FROM users WHERE password_hash LIKE '%Practice123%' OR password_salt LIKE '%Practice123%'").fetchone()[0]
    different = rows[0][2] != rows[1][2] and rows[0][1] != rows[1][1]
    return f"Plain-text passwords found: {plain}; hash length {len(rows[0][2])} characters; hashes different: {'yes' if different else 'no'}", plain == 0 and different


@case("TC-25", "NFR-10", "Equivalence partitioning (other user's data)", "Privacy between users", "Learner A (privacya) with one attempt; learner B (privacyb)", "Sign in as B, view the history, then try to delete A's attempt", "B sees none of A's attempts and cannot delete A's attempt")
def tc25(ctx):
    a, _, _ = sign_up(ctx["server"], "privacya")
    b, _, _ = sign_up(ctx["server"], "privacyb")
    _, saved = practise_and_save(a, "hello", ctx["right_attempt"])
    _, b_list = b.call("GET", "/api/attempts")
    delete_status, _ = b.call("POST", f"/api/attempts/{saved['attempt']['id']}/delete", {})
    _, a_list = a.call("GET", "/api/attempts")
    return f"B's history shows {len(b_list['attempts'])} attempts; B deleting A's attempt: status {delete_status}; A still has {len(a_list['attempts'])} attempt", len(b_list["attempts"]) == 0 and delete_status == 404 and len(a_list["attempts"]) == 1


# Sign library

@case("TC-26", "FR-4", "Equivalence partitioning (valid)", "Browse sign library", "Signed in as a learner", "Open the Sign library page", "The 5 signs are listed: Thank you, Hello, Please, Yes, No")
def tc26(ctx):
    client, _, _ = sign_up(ctx["server"], "libraryuser")
    status, data = client.call("GET", "/api/signs")
    names = [sign["name"] for sign in data.get("signs", [])]
    return f"Status {status}: {len(names)} signs listed ({', '.join(names)})", status == 200 and names == ["Thank you", "Hello", "Please", "Yes", "No"]


web_page_case("TC-27", "FR-5, FR-36", "Equivalence partitioning (search and filter values)", "Search and filter signs", "Search: hel; then Practice status filter: Not started", "Type hel in the search box; clear it; choose Not started in the Practice status filter", "Search shows only Hello; the filter shows only signs with no attempts; Clear filters shows all 5")


# Practice and scoring (the attempt is sent as recorded hand and body points from the dataset)

@case("TC-28", "FR-11, FR-12", "Equivalence partitioning (identical to reference)", "Known-good self-test", "Sign: Hello (reference compared with itself)", "Click Run known-good 100% test", "Score is 100%")
def tc28(ctx):
    status, data = ctx["learner"].call("GET", "/api/self-test/hello")
    return f"Status {status}: score {data.get('score')}%", status == 200 and data.get("score") == 100


@case("TC-29", "FR-11, FR-12, FR-15, FR-34", "Equivalence partitioning (valid attempt)", "Score a correct attempt", "Sign: Hello; attempt: a Hello recording by a different signer", "Do a timed attempt of Hello", "A score from 0 to 100 with hand position %, movement %, confidence % and feedback")
def tc29(ctx):
    status, data = ctx["learner"].call("POST", "/api/analyze", {"signId": "hello", "sequence": {"frames": ctx["right_attempt"]}})
    ctx["right_score"] = data.get("score")
    ctx["right_result"] = data
    movement = "not measured" if data.get("movementScore") is None else f"{data.get('movementScore')}%"
    ok = status == 200 and 0 <= data.get("score", -1) <= 100 and "confidence" in data and data.get("feedback", {}).get("handShape") and data.get("modelVersion") == CURRENT_SCORING
    return f"Status {status}: score {data.get('score')}%, hand {data.get('handScore')}%, movement {movement}, confidence {data.get('confidence')}%, feedback given", bool(ok)


@case("TC-30", "FR-14, NFR-5", "Equivalence partitioning (invalid, nothing detected)", "Error state: no pose detected", "Sign: Hello; attempt with no hands or body tracked (0 frames)", "Start an attempt and stay out of view for the 3 seconds", "No score; message starting \"We couldn't see your hands or body during the attempt.\"")
def tc30(ctx):
    status, data = ctx["learner"].call("POST", "/api/analyze", {"signId": "hello", "sequence": {"frames": []}})
    return f"Status {status}: {data.get('error')}", status == 422 and "score" not in data and data.get("error", "").startswith("We couldn't see your hands or body")


@case("TC-31", "FR-13, FR-14", "Equivalence partitioning (invalid, below confidence threshold)", "Error state: hands out of frame", "Sign: Hello; attempt where the body is visible but no hand points (0% hand coverage, threshold 20%)", "Do an attempt with your hands out of the frame", "No score; message \"Not enough hand landmarks were detected. Keep your signing hand visible and improve lighting, then try again.\"")
def tc31(ctx):
    status, data = ctx["learner"].call("POST", "/api/analyze", {"signId": "hello", "sequence": {"frames": without_hands(ctx["right_attempt"])}})
    return f"Status {status}: {data.get('error')}", status == 422 and "score" not in data and data.get("error", "").startswith("Not enough hand landmarks")


@case("TC-32", "FR-16, FR-17, FR-18", "Equivalence partitioning (valid input, wrong sign)", "Feedback for an incorrect attempt", "Sign selected: Hello; attempt: a Yes recording", "Perform a different sign while Hello is selected", "Lower score than the correct attempt (TC-29) and a What to fix list with at least one specific correction")
def tc32(ctx):
    status, data = ctx["learner"].call("POST", "/api/analyze", {"signId": "hello", "sequence": {"frames": ctx["wrong_attempt"]}})
    issues = data.get("details", {}).get("issues", [])
    titles = "; ".join(issue["title"] for issue in issues)
    return f"Status {status}: score {data.get('score')}% (correct attempt scored {ctx['right_score']}%); What to fix: {titles}", status == 200 and data.get("score", 100) < ctx["right_score"] and len(issues) >= 1


@case("TC-33", "FR-11, FR-12", "Equivalence partitioning (valid, other hand)", "Signing with the other hand", "Sign: Hello; attempt: the Hello reference as a mirror image", "Perform the sign with your other hand", "Recognised as the other hand; scored as a match (100%) with a note saying so")
def tc33(ctx):
    status, data = ctx["learner"].call("POST", "/api/analyze", {"signId": "hello", "sequence": {"frames": mirror(ctx["reference"]["frames"])}})
    other_hand = data.get("details", {}).get("usedOtherHand")
    return f"Status {status}: score {data.get('score')}%, other hand detected: {'yes' if other_hand else 'no'}", status == 200 and data.get("score") == 100 and other_hand is True


@case("TC-34", "NFR-1", "Boundary value (time limit 3 seconds)", "Time to show the result", "Sign: Hello; a full-length attempt", "Finish an attempt and measure how long the score takes", "Result returned in under 3 seconds")
def tc34(ctx):
    status, _ = ctx["learner"].call("POST", "/api/analyze", {"signId": "hello", "sequence": {"frames": ctx["right_attempt"]}})
    took = ctx["learner"].last_ms
    return f"Status {status}: result returned in {took} ms", status == 200 and took < 3000


@case("TC-35", "FR-20, NFR-20", "Equivalence partitioning (valid)", "Save attempt result", "The scored attempt from TC-29", "Finish an attempt, then open the practice history", "Attempt saved with sign, score, feedback, scoring version and time")
def tc35(ctx):
    result = ctx["right_result"]
    status, data = ctx["learner"].call("POST", "/api/attempts", {"receiptId": result["receiptId"]})
    _, history = ctx["learner"].call("GET", "/api/attempts")
    saved = history["attempts"][-1]
    ok = status == 201 and saved["signId"] == "hello" and saved["score"] == result["score"] and saved["feedback"]["handShape"] and saved["createdAt"] and saved["modelVersion"] == CURRENT_SCORING
    return f"Status {status}: saved sign {saved['signId']}, score {saved['score']}%, feedback saved, time recorded", bool(ok)


web_page_case("TC-36", "FR-30, NFR-11", "State machine (no camera to camera on)", "Camera permission", "Chrome, camera not yet allowed for the site", "Click Try it yourself, read the screen, then click Enable camera", "An explanation of why the camera is needed appears first; the browser only asks for permission after clicking Enable camera")
web_page_case("TC-37", "FR-32, FR-33", "State machine (Ready, Countdown, Recording, Paused, Analysing, Feedback)", "Timed attempt states", "Camera on, Hello selected", "Click Start timed attempt; press Pause during recording; press Resume; let it finish", "3-2-1 countdown shown; Pause freezes the timer and shows Paused; Resume continues; scoring starts at the end and the camera turns off")
web_page_case("TC-38", "FR-32", "State machine (Recording to Ready by Stop)", "Stop an attempt", "Camera on, attempt in progress", "Start an attempt and click Stop during the recording", "Returns to Start timed attempt; nothing is scored or saved (attempt count unchanged)")
web_page_case("TC-39", "FR-19, FR-35", "State machine (Feedback to Camera by Try again)", "Retry and review", "Feedback screen after an attempt", "Look at the attempt replay, then click Try again", "Your attempt replays next to the reference; Try again turns the camera back on straight away")


# Progress, goals and leaderboard

@case("TC-40", "FR-21", "Equivalence partitioning (valid)", "Practice history and delete", "Learner with 2 saved attempts", "Open My progress, then delete one attempt from the history", "Both attempts listed with their dates; after deleting, one attempt is left")
def tc40(ctx):
    client, _, _ = sign_up(ctx["server"], "historyuser")
    for _ in range(2):
        practise_and_save(client, "hello", ctx["right_attempt"])
    _, before = client.call("GET", "/api/attempts")
    status, _ = client.call("POST", f"/api/attempts/{before['attempts'][0]['id']}/delete", {})
    _, after = client.call("GET", "/api/attempts")
    dated = all(attempt["createdAt"] for attempt in before["attempts"])
    return f"Listed {len(before['attempts'])} attempts with dates; delete: status {status}; {len(after['attempts'])} attempt left", len(before["attempts"]) == 2 and dated and status == 200 and len(after["attempts"]) == 1


@case("TC-41", "FR-26", "Boundary value (target score 1 to 100)", "Goal target score", "Target scores: 0, 1, 100, 101 for Hello", "Type each target in the Goals box for Hello and click Save", "0 and 101 rejected with \"Choose a target score from 1 to 100.\"; 1 and 100 saved")
def tc41(ctx):
    results = {value: ctx["learner"].call("POST", "/api/goals", {"signId": "hello", "targetScore": value})[0] for value in (0, 1, 100, 101)}
    summary = ", ".join(f"{value}: {'saved' if status == 200 else 'rejected'}" for value, status in results.items())
    return summary, results == {0: 400, 1: 200, 100: 200, 101: 400}


@case("TC-42", "FR-27", "Decision table (role, opted in)", "Leaderboard", "Learner opted in (boardin); learner not opted in (boardout); admin opted in", "Each user does an attempt; boardin and admin turn on Show me on the leaderboard; open the leaderboard", "Only the opted-in learner is listed, with name and best scores; the learner who did not opt in and the admin are not listed")
def tc42(ctx):
    board_in, _, _ = sign_up(ctx["server"], "boardin", name="Board In")
    board_out, _, _ = sign_up(ctx["server"], "boardout", name="Board Out")
    admin, _, _ = sign_in(ctx["server"], "admin", "admin")
    for client in (board_in, board_out, admin):
        practise_and_save(client, "hello", ctx["right_attempt"])
    board_in.call("POST", "/api/account/leaderboard", {"optIn": True})
    admin.call("POST", "/api/account/leaderboard", {"optIn": True})
    status, data = board_out.call("GET", "/api/leaderboard")
    names = [entry["name"] for entry in data.get("entries", [])]
    return f"Status {status}: listed {', '.join(names) or 'nobody'}", status == 200 and names == ["Board In"]


# Administration

@case("TC-43", "FR-28, NFR-10", "Decision table (signed out, learner, admin)", "Admin access", "Signed out; learner alextan01; admin (admin/admin)", "Try to open the admin sign list as each user", "Signed out: asked to sign in; learner: refused; admin: allowed")
def tc43(ctx):
    signed_out, _ = Client(ctx["server"]).call("GET", "/api/admin/signs")
    learner, _ = ctx["learner"].call("GET", "/api/admin/signs")
    admin_status, _ = ctx["admin"].call("GET", "/api/admin/signs")
    return f"Signed out: status {signed_out}; learner: status {learner}; admin: status {admin_status}", signed_out == 401 and learner == 403 and admin_status == 200


@case("TC-44", "FR-28", "State machine (sign: active, removed, restored)", "Add, remove and restore a sign", "New sign: Good morning (Intermediate, Greetings, ASL, blue), with a reference so the learner can practise it", "As admin add the sign and upload its reference; the learner practises it once; the admin then removes it and restores it, and the learner's sign list is checked each time", "Learners see the sign after adding, not after removing (their history is kept), and again after restoring")
def tc44(ctx):
    admin, learner = ctx["admin"], ctx["learner"]
    names = lambda: [s["id"] for s in learner.call("GET", "/api/signs")[1]["signs"]]
    add_status, _ = admin.call("POST", "/api/admin/signs", {"name": "Good morning", "level": "Intermediate", "category": "Greetings", "language": "ASL", "color": "blue"})
    after_add = "good-morning" in names()
    reference = hand_frames(ranked(ctx["recordings"], "yes")[0])[:40]
    admin.call("POST", "/api/admin/signs/good-morning/reference", {"frames": reference})
    practise_and_save(learner, "good-morning", reference)
    admin.call("POST", "/api/admin/signs/good-morning/remove", {})
    after_remove = "good-morning" in names()
    history_kept = any(a["signId"] == "good-morning" for a in learner.call("GET", "/api/attempts")[1]["attempts"])
    admin.call("POST", "/api/admin/signs/good-morning/restore", {})
    after_restore = "good-morning" in names()
    yes = lambda value: "yes" if value else "no"
    return f"Add: status {add_status}, visible to learners: {yes(after_add)}; after remove: visible: {yes(after_remove)}, learner history kept: {yes(history_kept)}; after restore: visible: {yes(after_restore)}", add_status == 201 and after_add and not after_remove and history_kept and after_restore


@case("TC-45", "FR-38", "Boundary value (at least 10 frames with a hand)", "Reference upload quality check", "Reference for Good morning with 9 hand frames, then with 10 hand frames", "As admin upload a reference that has 9 frames with a visible hand, then one with 10", "9 frames rejected (\"A hand needs to be visible in at least 10 frames (found 9).\"); 10 frames accepted")
def tc45(ctx):
    frames = hand_frames(ranked(ctx["recordings"], "yes")[0])
    nine, nine_data = ctx["admin"].call("POST", "/api/admin/signs/good-morning/reference", {"frames": frames[:9]})
    ten, _ = ctx["admin"].call("POST", "/api/admin/signs/good-morning/reference", {"frames": frames[:10]})
    return f"9 hand frames: status {nine} ({nine_data.get('error')}); 10 hand frames: status {ten} (accepted)", nine == 400 and ten == 201


@case("TC-46", "FR-29", "Equivalence partitioning (valid)", "Usage analytics", "Admin signed in; learners have saved attempts", "Open the Admin page and look at Usage", "Totals for learners, attempts, average score, attempts per day and per sign; no learner names or usernames shown")
def tc46(ctx):
    status, data = ctx["admin"].call("GET", "/api/admin/analytics")
    text = json.dumps(data)
    private = any(word in text for word in ("alextan01", "Alex Tan", "privacya", "Board In"))
    return f"Status {status}: {data.get('learners')} learners, {data.get('attempts')} attempts, average {data.get('averageScore')}%, {len(data.get('attemptsPerDay', []))} days shown; names or usernames shown: {'yes' if private else 'no'}", status == 200 and len(data.get("attemptsPerDay", [])) == 7 and not private


# Robustness and security (added after reviewing the first round of results)

@case("TC-47", "FR-20, NFR-20", "Equivalence partitioning (invalid, no analysis)", "Forged result", "Score 100 and scoring version fake-v99 sent straight to the save step, with no analysis behind it", "Send a made-up result to the save step without doing an attempt", "Refused with \"This result did not come from an analysis, so it cannot be saved.\" and nothing is added to the history")
def tc47(ctx):
    client, _, _ = sign_up(ctx["server"], "forger1")
    status, data = client.call("POST", "/api/attempts", {"signId": "hello", "score": 100, "feedback": {"handShape": "ok", "movement": "ok"}, "modelVersion": "fake-v99"})
    _, history = client.call("GET", "/api/attempts")
    return f"Status {status}, refused with \"{data.get('error')}\" Attempts in history: {len(history['attempts'])}", status == 400 and len(history["attempts"]) == 0


@case("TC-48", "FR-20, NFR-20", "State machine (receipt unused, then used)", "Same result saved twice", "One scored Hello attempt; its receipt is sent to the save step twice at the same moment", "Score an attempt, then send two save requests with the same receipt together", "Only one attempt is saved; the second request is refused")
def tc48(ctx):
    client, _, _ = sign_up(ctx["server"], "repeat1")
    _, result = analyse(client, "hello", ctx["right_attempt"])
    with ThreadPoolExecutor(2) as pool:
        statuses = sorted(pool.map(lambda _: client.call("POST", "/api/attempts", {"receiptId": result["receiptId"]})[0], range(2)))
    _, history = client.call("GET", "/api/attempts")
    return f"Save requests: status {statuses[0]} and {statuses[1]}; attempts saved: {len(history['attempts'])}", statuses == [201, 409] and len(history["attempts"]) == 1


@case("TC-49", "FR-20, NFR-10", "Decision table (receipt belongs to user: no, yes)", "Using someone else's result", "Learner A scores an attempt; learner B tries to save it with A's receipt", "Sign in as B and send A's receipt to the save step, then let A save it", "B is refused and nothing is added to B's history; A can still save it")
def tc49(ctx):
    owner, _, _ = sign_up(ctx["server"], "owner1")
    other, _, _ = sign_up(ctx["server"], "other1")
    _, result = analyse(owner, "hello", ctx["right_attempt"])
    other_status, other_data = other.call("POST", "/api/attempts", {"receiptId": result["receiptId"]})
    _, other_history = other.call("GET", "/api/attempts")
    owner_status, _ = owner.call("POST", "/api/attempts", {"receiptId": result["receiptId"]})
    return f"B: status {other_status}, refused, and B's history has {len(other_history['attempts'])} attempts; A saving it: status {owner_status}", other_status == 409 and len(other_history["attempts"]) == 0 and owner_status == 201


@case("TC-50", "FR-13, FR-14", "Boundary value (below minimum of 8 frames)", "Very short attempt", "Sign: Hello; an attempt with 7 frames", "Send an attempt that only has 7 frames", "No score; message \"The attempt was too short to score. Perform the whole sign during the 3-second window, then try again.\"")
def tc50(ctx):
    status, data = analyse(ctx["learner"], "hello", [f for f in ctx["right_attempt"] if any(f["left_handMask"]) or any(f["right_handMask"])][:7])
    return f"Status {status}: {data.get('error')}", status == 422 and "score" not in data and data.get("error", "").startswith("The attempt was too short")


@case("TC-51", "FR-12, FR-13", "Boundary value (minimum of 8 frames)", "Shortest attempt that is scored", "Sign: Hello; an attempt with 8 frames", "Send an attempt that has exactly 8 frames", "The attempt is scored")
def tc51(ctx):
    status, data = analyse(ctx["learner"], "hello", [f for f in ctx["right_attempt"] if any(f["left_handMask"]) or any(f["right_handMask"])][:8])
    return f"Status {status}: score {data.get('score')}%", status == 200 and 0 <= data.get("score", -1) <= 100


@case("TC-52", "FR-14, NFR-5", "Equivalence partitioning (invalid, broken data)", "Broken attempt data", "Sign: Hello; 10 frames that are missing the hand and body points", "Send an attempt whose frames are not in the expected format", "No score and no crash; message \"The attempt data was not in the expected format, so it could not be scored. Please try again.\"")
def tc52(ctx):
    status, data = analyse(ctx["learner"], "hello", [{"frame": index, "broken": True} for index in range(10)])
    return f"Status {status}: {data.get('error')}", status == 400 and data.get("error", "").startswith("The attempt data was not in the expected format")


@case("TC-53", "FR-13, FR-14", "Equivalence partitioning (invalid, shoulders not found)", "Shoulders out of view", "Sign: Hello; the TC-29 attempt with both shoulders marked as not found in every frame", "Send an attempt where the shoulders were never found", "No score; message \"Both shoulders need to be visible for most of the attempt. Step back so the camera shows you from head to waist, then try again.\"")
def tc53(ctx):
    status, data = analyse(ctx["learner"], "hello", [{**f, "normalizationValid": False} for f in ctx["right_attempt"]])
    return f"Status {status}: {data.get('error')}", status == 422 and "score" not in data and data.get("error", "").startswith("Both shoulders need to be visible")


@case("TC-54", "FR-37", "State machine (reset link unused, then used)", "Same reset link used twice at once", "Account resetrace with an email; one reset link; new passwords FirstPass1 and SecondPass2 sent together", "Ask for a reset link, then send two resets with the same link at the same moment", "Only one reset is accepted and the other is refused; only the accepted password works")
def tc54(ctx):
    sign_up(ctx["server"], "resetrace", "race@example.com")
    Client(ctx["server"]).call("POST", "/api/auth/forgot", {"identifier": "resetrace"})
    with open(ctx["server"].file("outbox.log"), encoding="utf-8") as handle:
        token = json.loads(handle.read().strip().splitlines()[-1])["text"].split("token=")[1].split()[0]
    passwords = ["FirstPass1", "SecondPass2"]
    with ThreadPoolExecutor(2) as pool:
        statuses = list(pool.map(lambda pw: Client(ctx["server"]).call("POST", "/api/auth/reset", {"token": token, "password": pw, "confirmPassword": pw})[0], passwords))
    winner = passwords[statuses.index(200)] if statuses.count(200) == 1 else None
    loser = passwords[1 - passwords.index(winner)] if winner else None
    winner_login = sign_in(ctx["server"], "resetrace", winner)[1] if winner else None
    loser_login = sign_in(ctx["server"], "resetrace", loser)[1] if loser else None
    return f"Reset requests: status {statuses[0]} and {statuses[1]}; accepted password signs in: status {winner_login}; refused password: status {loser_login}", sorted(statuses) == [200, 400] and winner_login == 200 and loser_login == 401


@case("TC-55", "FR-38", "Equivalence partitioning (invalid and valid file content)", "Fake video upload", "Admin; reference video for Good morning: a plain text file labelled as MP4, then a file with a real MP4 header", "As admin upload the text file as the reference video, then upload the real MP4 file", "The text file is refused with \"That file is not a valid MP4, WebM or MOV video.\"; the real MP4 file is accepted")
def tc55(ctx):
    fake_status, fake = ctx["admin"].upload("/api/admin/signs/good-morning/reference/video", b"this is plain text, not a video", "video/mp4")
    mp4_header = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + bytes(64)
    real_status, _ = ctx["admin"].upload("/api/admin/signs/good-morning/reference/video", mp4_header, "video/mp4")
    return f"Text file: status {fake_status} ({fake.get('error')}); real MP4 file: status {real_status} (accepted)", fake_status == 400 and real_status == 201



# Error handling on the web page and browser support

web_page_case("TC-56", "FR-30, NFR-11", "State machine (permission prompt open, learner leaves)", "Leaving while the browser asks for the camera", "Chrome, camera permission for the site set to Ask", "Click Try it yourself, then Enable camera; while the permission prompt is still showing, click Back to signs; then click Allow on the prompt", "The sign list stays on screen with no camera error; the camera light does not stay on")
web_page_case("TC-57", "FR-20, NFR-5", "State machine (Feedback, save failed, saved)", "Saving a result fails", "Chrome DevTools network request blocking with the pattern api/attempts", "Turn on request blocking for api/attempts and do a timed attempt of Hello; when the score appears, turn request blocking off and click Try saving again", "The score and feedback still show, with the message \"Your attempt couldn't be saved\" and a Try saving again button; after unblocking, the result saves, the message goes away and My progress shows one more attempt")
web_page_case("TC-58", "FR-2, NFR-5", "State machine (signed in, session ended elsewhere)", "Session ends while the app is open", "The same learner signed in on two tabs", "Log out in the first tab; in the second tab click My progress; then sign in again", "The second tab goes to the sign-in page with the message \"Your session has ended. Please sign in again.\"; signing in works and the message is gone (a normal log out shows no message)")
web_page_case("TC-59", "FR-4, NFR-5", "Boundary value (zero signs available)", "Empty sign library", "Admin removes all 5 signs, then restores them afterwards", "As admin remove every sign; sign in as a learner and open Practice and Sign library; as admin restore the signs", "Practice and Sign library show \"No signs are available yet\" and \"An admin needs to add a sign before you can practise.\" with no errors; the signs come back after they are restored")
web_page_case("TC-60", "NFR-13", "Equivalence partitioning (supported browser: Chrome)", "Works in Chrome", "Latest Chrome", "Sign in, practise Hello with the camera, check the score and replay, then open My progress", "Camera, scoring, replay and My progress all work and the layout looks right")
web_page_case("TC-61", "NFR-13", "Equivalence partitioning (supported browser: Edge)", "Works in Edge", "Latest Edge", "Sign in, practise Hello with the camera, check the score and replay, then open My progress", "Camera, scoring, replay and My progress all work and the layout looks right")
web_page_case("TC-62", "NFR-13", "Equivalence partitioning (supported browser: Safari)", "Works in Safari", "Latest Safari", "Sign in, practise Hello with the camera, check the score and replay, then open My progress", "Camera, scoring, replay and My progress all work and the layout looks right")
web_page_case("TC-63", "NFR-13", "Equivalence partitioning (supported browser: Firefox)", "Works in Firefox", "Latest Firefox", "Sign in, practise Hello with the camera, check the score and replay, then open My progress", "Camera, scoring, replay and My progress all work and the layout looks right")

# ---------------------------------------------------------------- run everything


def main():
    server = TestServer()
    results = []
    try:
        server.start()
        recordings = load_recordings()
        hello = ranked(recordings, "hello")
        ctx = {
            "server": server,
            "recordings": recordings,
            "reference": hello[0],
            # A Hello recording that is not one of the three references, standing in for a learner's attempt
            "right_attempt": next(r for r in hello[3:] if len(hand_frames(r)) >= 20)["frames"],
            "wrong_attempt": ranked(recordings, "yes")[4]["frames"],
            "alex": Client(server),
        }
        for test in CASES:
            if test["id"] == "TC-28":
                # From the practice tests on, use one learner and the admin account
                ctx["learner"], _, _ = sign_up(server, "practiceuser")
                ctx["admin"], _, _ = sign_in(server, "admin", "admin")
            if test["web_page"]:
                results.append({**test, "actual": "", "status": "Web page"})
                continue
            try:
                actual, passed = test["run"](ctx)
            except Exception as error:  # a crash counts as a failed test, with the reason recorded
                actual, passed = f"Error while running the test: {error}", False
            results.append({**test, "actual": actual, "status": "Pass" if passed else "Fail"})
    finally:
        if server.process:
            server.stop()
        server.remove()

    with open(RESULTS_FILE, "w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["Test ID", "Requirement", "Technique", "Test item", "Input", "Steps", "Expected result", "Actual result", "Status"])
        for r in results:
            writer.writerow([r["id"], r["requirement"], r["technique"], r["item"], r["inputs"], r["steps"], r["expected"], r["actual"], r["status"]])

    for r in results:
        print(f"{r['id']}  {r['status']:<6}  {r['item']}")
    automated = [r for r in results if r["status"] != "Web page"]
    passed = sum(r["status"] == "Pass" for r in automated)
    print(f"\n{passed} of {len(automated)} automated tests passed; {len(results) - len(automated)} tests are checked on the web page.")
    print(f"Results saved to {os.path.relpath(RESULTS_FILE, PROJECT)}")
    return 0 if passed == len(automated) else 1


if __name__ == "__main__":
    sys.exit(main())
