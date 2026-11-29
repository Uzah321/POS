<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{ $body->subject }}</title>
</head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
        <tr>
          <td style="background:#0b1f44;padding:24px 28px;" align="left">
            @if ($logo)
              <img src="{{ $message->embedData($logo[0], 'logo', $logo[1]) }}" alt="{{ $body->storeName }}" style="max-height:48px;max-width:200px;display:block;background:#ffffff;border-radius:6px;padding:4px;">
            @else
              <span style="font-size:20px;font-weight:700;color:#ffffff;">{{ $body->storeName }}</span>
            @endif
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 8px 28px;">
            <p style="margin:0 0 6px 0;font-size:14px;color:#64748b;">Hi {{ $body->customerName }},</p>
            <h1 style="margin:0 0 16px 0;font-size:24px;line-height:1.3;color:#0b1f44;">{{ $body->heading }}</h1>
            @foreach ($body->paragraphs as $paragraph)
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;color:#334155;">{{ $paragraph }}</p>
            @endforeach
          </td>
        </tr>
        @if ($body->rows)
        <tr>
          <td style="padding:8px 28px 8px 28px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:8px;border-collapse:separate;">
              @foreach ($body->rows as [$label, $value])
                <tr>
                  <td style="padding:10px 14px;font-size:14px;color:#64748b;{{ $loop->last ? '' : 'border-bottom:1px solid #f1f5f9;' }}">{{ $label }}</td>
                  <td align="right" style="padding:10px 14px;font-size:14px;font-weight:600;color:#0f172a;{{ $loop->last ? '' : 'border-bottom:1px solid #f1f5f9;' }}">{{ $value }}</td>
                </tr>
              @endforeach
            </table>
          </td>
        </tr>
        @endif
        @if ($body->howToRedeem)
        <tr>
          <td style="padding:16px 28px 8px 28px;">
            <p style="margin:0 0 8px 0;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#1f63e6;">Using your points</p>
            @foreach ($body->howToRedeem as $line)
              <p style="margin:0 0 6px 0;font-size:14px;line-height:1.5;color:#334155;">{{ $line }}</p>
            @endforeach
          </td>
        </tr>
        @endif
        <tr>
          <td style="padding:20px 28px 28px 28px;">
            <p style="margin:0;font-size:12px;line-height:1.5;color:#94a3b8;">You're receiving this because you're a member of our loyalty programme at {{ $body->storeName }}. To stop these emails, ask us at the till.</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>
