"use client";

import { usePassengerMessages } from "../../../lib/i18n";

export default function TrialTerms() {
  const { trial: trialT } = usePassengerMessages();

  return (
    <main
      style={{ padding: 18, maxWidth: 640, margin: "0 auto", lineHeight: 1.7 }}
    >
      <h1 style={{ fontSize: 20 }}>{trialT.termsTitle}</h1>
      {trialT.termsBody.map((paragraph) => (
        <p key={paragraph}>{paragraph}</p>
      ))}
      <a href="/trial">{trialT.backToTrial}</a>
    </main>
  );
}
