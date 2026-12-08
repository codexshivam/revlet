import React from 'react';

type JsonLdProps = {
  data: Record<string, any>;
  nonce?: string;
};

export function JsonLd({ data, nonce }: JsonLdProps) {
  // Sanitize '<' to prevent script breakout / XSS in serialized JSON
  const safeJson = JSON.stringify(data).replace(/</g, '\\u003c');
  return (
    <script
      type="application/ld+json"
      nonce={nonce}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: safeJson }}
    />
  );
}
