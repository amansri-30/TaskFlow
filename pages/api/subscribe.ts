import type { NextApiRequest, NextApiResponse } from "next";
import connectDB from "../../lib/connectDB";
import Subscriber from "@/models/subscriberModel";
import { handleRes } from "@/middleware/resHandler";
import { catchAsyncError } from "@/middleware/catchAsyncError";
import { rateLimit, clientKey } from "@/lib/rateLimit";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const subscribeHandler = catchAsyncError(
  async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== "POST")
      return handleRes(res, 405, false, "Only POST requests are allowed");

    const { email } = req.body || {};
    if (!email || typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      return handleRes(res, 400, false, "Please enter a valid email address");
    }
    // RFC 5321 puts the maximum address at 254 characters; the regex accepts a
    // megabyte of non-space text, and nothing downstream has a length cap.
    if (email.trim().length > 254) {
      return handleRes(res, 400, false, "That email address is too long");
    }

    await connectDB();

    const normalized = email.trim().toLowerCase();
    // Checked only to produce a friendly message. It is not the enforcement
    // mechanism -- `findOne`-then-`create` is a TOCTOU, and when several
    // identical requests arrive together they all pass the check and the
    // duplicates surface as a raw "That value is already in use." from
    // catchAsyncError, which reads like a server fault. The unique index on the
    // collection is what actually prevents the duplicate; a 11000 here is the
    // expected outcome of that race, not an error to report verbatim.
    const existing = await Subscriber.findOne({ email: normalized });
    if (existing) {
      return handleRes(res, 409, false, "You are already subscribed");
    }

    // Unauthenticated write: distinct emails alone do not bound it, since a
    // script can mint new ones as fast as the network allows. Count only a
    // valid address that would actually create a row — ten typos or ten
    // repeats of an existing address must not lock out a real new subscriber.
    // The duplicate lookup above is indexed and read-only, so it can safely
    // answer without spending the write budget.
    if (!rateLimit(`subscribe:${clientKey(req)}`, 10, 10 * 60_000)) {
      return handleRes(
        res,
        429,
        false,
        "Too many attempts. Please try again in a few minutes."
      );
    }

    try {
      await Subscriber.create({ email: normalized });
    } catch (err: any) {
      if (err?.code === 11000) {
        return handleRes(res, 409, false, "You are already subscribed");
      }
      throw err;
    }

    handleRes(res, 200, true, "Subscription successful");
  }
);

export default subscribeHandler;