import { describe, expect, it } from "bun:test";
import { manualApprovalNoticeClock } from "@/engine/voice/__tests__/approval-notice-clock-fixture.ts";
import {
  APPROVAL_NOTICE_COOLDOWN_MS,
  APPROVAL_NOTICE_DELAY_MS,
  ApprovalNotice,
} from "@/engine/voice/approval-notice.ts";

function setup(heard = true) {
  const clock = manualApprovalNoticeClock();
  let told = 0;
  const notice = new ApprovalNotice(() => {
    told += 1;
    return heard;
  }, clock);
  return { clock, notice, told: () => told };
}

describe("ApprovalNotice", () => {
  it("tells nothing before the delay has passed", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS - 1);
    expect(told()).toBe(0);
  });

  it("tells once when an approval is still open after the delay", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    expect(told()).toBe(1);
  });

  it("tells nothing for an approval answered inside the delay", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS - 1);
    notice.update(false);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS * 2);
    expect(told()).toBe(0);
  });

  it("tells once for a wait that stays open, however long", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS * 5);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS * 5);
    expect(told()).toBe(1);
  });

  it("tells nothing when the wait ends", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    notice.update(false);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS * 2);
    expect(told()).toBe(1);
  });

  it("tells nothing for a second wait that opens and ends inside the cooldown", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    notice.update(false);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS - 1);
    notice.update(false);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS * 2);
    expect(told()).toBe(1);
  });

  it("tells a second wait opened inside the cooldown once the cooldown ends, if still open", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    notice.update(false);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS - 1);
    expect(told()).toBe(1);
    clock.advance(1);
    expect(told()).toBe(2);
  });

  it("tells a second wait opened after the cooldown once its own delay has passed", () => {
    const { clock, notice, told } = setup();
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    notice.update(false);
    clock.advance(APPROVAL_NOTICE_COOLDOWN_MS);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS - 1);
    expect(told()).toBe(1);
    clock.advance(1);
    expect(told()).toBe(2);
  });

  it("starts no cooldown when nothing was there to hear the notice", () => {
    const { clock, notice, told } = setup(false);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    notice.update(false);
    notice.update(true);
    clock.advance(APPROVAL_NOTICE_DELAY_MS);
    expect(told()).toBe(2);
  });
});
