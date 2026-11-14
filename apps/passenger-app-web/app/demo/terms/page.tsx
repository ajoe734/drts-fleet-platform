"use client";

import { usePassengerMessages } from "../../../lib/i18n";

export default function DemoTermsPage() {
  const { demoLocal: T } = usePassengerMessages();

  return (
    <main style={{ padding: 24 }}>
      <h1>{T.termsTitle}</h1>
      <p>{T.legalBody}</p>
      <a href="/demo">{T.about}</a>
    </main>
  );
}
