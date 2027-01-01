"use client";

import { createContext } from "react";

export type ReviewPaymentProvider = "fake" | "ecpay" | null;

// The standalone rehearsal uses the original synthetic profile. In the app,
// ReviewDemoProvider always supplies a value, including null for an incomplete
// configuration. The review flag is a separate prerequisite for both paths.
export const ReviewPaymentContext =
  createContext<ReviewPaymentProvider>("fake");
