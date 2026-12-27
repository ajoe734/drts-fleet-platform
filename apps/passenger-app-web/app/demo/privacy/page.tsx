"use client";

import { usePassengerMessages } from "../../../lib/i18n";

export default function DemoPrivacyPage() {
  const { demoLocal: T } = usePassengerMessages();

  return (
    <main style={{ padding: 24 }}>
      <h1>{T.privacyTitle}</h1>
      <p>{T.privacyBody}</p>
      <a href="/demo">{T.about}</a>
    </main>
  );
}
