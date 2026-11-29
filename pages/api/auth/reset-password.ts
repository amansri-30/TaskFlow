import type { NextApiRequest, NextApiResponse } from "next";
import crypto from "crypto";
import bcrypt from "bcrypt";
import connectDB from "../../../lib/connectDB";
import User from "@/models/userModel";
import { passwordPolicyError } from "@/lib/passwordPolicy";
import { handleRes } from "@/middleware/resHandler";
import { catchAsyncError } from "@/middleware/catchAsyncError";
import { rateLimit, clientKey } from "@/lib/rateLimit";
import { saveCookie } from "@/lib/saveCookies";

const resetPassword = catchAsyncError(
  async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== "POST")
      return handleRes(res, 405, false, "Only POST requests are allowed");

    const { token, password } = req.body || {};
    if (!token || typeof token !== "string" || !password) {
      return handleRes(res, 400, false, "Reset token and new password are required");
    }
    // Shared with /api/auth/register so the two entry points cannot drift.
    const policyError = passwordPolicyError(password);
    if (policyError) return handleRes(res, 400, false, policyError);

    // A 256-bit token is not guessable, but each attempt still costs a Mongo
    // conditional update plus a bcrypt hash. Cap the source so the endpoint
    // cannot be used as a compute/DB amplifier. Only a well-formed request with
    // an acceptable password gets here: ten typos or empty bodies must never
    // block the real reset that follows.
    if (!rateLimit(`reset:${clientKey(req)}`, 10, 10 * 60_000)) {
      return handleRes(res, 429, false, "Too many attempts. Please try again later");
    }

    await connectDB();

    const hashedToken = crypto
      .createHash("sha256")
      .update(token.trim())
      .digest("hex");

    // Claim the token with a single conditional update rather than reading the
    // user and saving them back. The previous find-then-save made "single use"
    // true only by luck of timing: two parallel requests carrying the same valid
    // token both matched the read before either write landed, so both answered
    // "Password reset successfully" while the second silently overwrote the
    // password the first caller believed it had set. Matching the token in the
    // filter makes exactly one of them win; the loser resolves to null and is
    // told the token is invalid, which is what it is by then.
    const updated = await User.findOneAndUpdate(
      {
        resetPasswordToken: hashedToken,
        resetPasswordExpire: { $gt: new Date() },
      },
      {
        $set: {
          password: await bcrypt.hash(password, 10),
          passwordChangedAt: new Date(),
          // A password reset is proof of ownership too, so it ends any failed
          // sign-in lockout just as a correct login does. Without this, a user
          // who forgot their password after eight wrong guesses could reset it
          // successfully and still get a 429 for the next hour.
          loginAttempts: 0,
          lockedUntil: null,
          lockoutCount: 0,
        },
        // A real $unset, so the token cannot be replayed afterwards.
        $unset: { resetPasswordToken: 1, resetPasswordExpire: 1 },
      },
      { new: true }
    );

    if (!updated) {
      return handleRes(res, 400, false, "Reset token is invalid or has expired");
    }

    // The reset just bumped `passwordChangedAt`, which invalidates every token
    // issued before it -- including the one in this browser's cookie. Leaving
    // it there means middleware still sees a `token` and sends /login straight
    // to /dashboard, whose fetch then 401s and bounces back, so the user's
    // reward for a successful reset was a flicker through a broken dashboard.
    saveCookie(res, null, false);

    handleRes(res, 200, true, "Password reset successfully. You can now log in.");
  }
);

export default resetPassword;