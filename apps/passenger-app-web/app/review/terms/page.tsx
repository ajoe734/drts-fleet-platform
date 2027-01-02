"use client";

import { usePassengerMessages } from "../../../lib/i18n";

export default function ReviewTerms() {
  const { review: t } = usePassengerMessages();

  return (
    <main style={{ padding: 18 }}>
      <h1>{t.termsTitle}</h1>
      <p>{t.termsVersion}</p>
      <p>{t.termsPersistence}</p>
      <p>{t.termsSimulation}</p>
      <a href="/review">{t.backToReview}</a>
    </main>
  );
}
