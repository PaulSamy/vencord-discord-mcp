// Run with: node --test test/utils.test.mjs   (Node 22.18+ loads utils.ts directly, no build step)
import assert from "node:assert/strict";
import { test } from "node:test";

import { clip, extractDeadlines, normalize, rank, shortTime, snowflakeTime, timeLeft } from "../utils.ts";

const iso = ms => new Date(ms).toISOString().slice(0, 16);
const due = (text, posted) => extractDeadlines(text, Date.parse(posted)).map(d => iso(d.due));

test("month-name dates with time", () => {
    assert.deepEqual(due("Registration Deadline: Sunday, December 13 at 13:00 UTC", "2026-12-05T05:33Z"), ["2026-12-13T13:00"]);
    assert.deepEqual(due("Due 3rd of March at 5pm", "2027-02-01T00:00Z"), ["2027-03-03T17:00"]);
});

test("dates without a year roll over to next year", () => {
    assert.deepEqual(due("Submit by January 15", "2026-12-20T10:00Z"), ["2027-01-15T23:59"]);
});

test("relative windows count from the post time", () => {
    assert.deepEqual(due("You have 24 hours from the time this announcement is posted", "2026-12-06T17:17Z"), ["2026-12-07T17:17"]);
    assert.deepEqual(due("Deadline: 3 days", "2026-12-06T00:00Z"), ["2026-12-09T00:00"]);
});

test("numeric and ISO dates", () => {
    assert.deepEqual(due("Deadline 13/12 at 18:00", "2026-12-01T00:00Z"), ["2026-12-13T18:00"]);
    assert.deepEqual(due("due 12/13/2026", "2026-12-01T00:00Z"), ["2026-12-13T23:59"]);
    assert.deepEqual(due("submit by 2027-01-05", "2026-12-01T00:00Z"), ["2027-01-05T23:59"]);
});

test("ambiguous numeric dates are skipped", () => {
    assert.deepEqual(due("deadline 05/06", "2026-12-01T00:00Z"), []);
});

test("weekdays, today and tomorrow", () => {
    // 2026-12-10 is a Thursday
    assert.deepEqual(due("Submit by Sunday", "2026-12-10T12:00Z"), ["2026-12-13T23:59"]);
    assert.deepEqual(due("due Thursday at 9pm", "2026-12-10T12:00Z"), ["2026-12-17T21:00"]);
    assert.deepEqual(due("Send it by tomorrow 10:00", "2026-12-10T12:00Z"), ["2026-12-11T10:00"]);
    assert.deepEqual(due("deadline is tonight", "2026-12-10T12:00Z"), ["2026-12-10T23:59"]);
});

test("no deadline word means no deadline", () => {
    assert.deepEqual(due("My birthday is March 3", "2027-02-01T00:00Z"), []);
    assert.deepEqual(due("see you on Friday", "2026-12-10T12:00Z"), []);
    assert.deepEqual(due("the meeting starts at 13:00", "2026-12-10T12:00Z"), []);
});

test("fuzzy ranking", () => {
    const hits = rank("mark", [{ id: "1", label: "Mark" }, { id: "2", label: "┆﹒roles﹒market﹒" }, { id: "3", label: "Lola" }]);
    assert.equal(hits[0].label, "Mark");
    assert.equal(hits[0].score, 100);
    assert.ok(hits.every(h => h.label !== "Lola"));
    assert.equal(normalize("┆﹒Roles﹒"), "roles");
});

test("formatting helpers", () => {
    assert.equal(clip("a  b\n c", 10), "a b c");
    assert.equal(clip("abcdefghij", 5), "abcd…");
    assert.equal(clip("ab🚨🚨🚨cd", 4), "ab🚨…");
    assert.equal(shortTime("2026-12-08T19:20:00Z", new Date("2026-06-01Z")), "12-08 19:20");
    assert.equal(shortTime("2025-12-08T19:20:00Z", new Date("2026-06-01Z")), "2025-12-08 19:20");
    assert.equal(timeLeft(Date.now() + 26 * 3_600_000 + 60_000), "1d2h");
    assert.match(timeLeft(Date.now() - 3 * 3_600_000), /^past 3h/);
});

test("snowflake timestamps", () => {
    assert.equal(new Date(snowflakeTime("1580547662548045887")).toISOString(), "2026-12-10T11:32:07.907Z");
});
