{{ $body->storeName }}

Hi {{ $body->customerName }},

{{ $body->heading }}

@foreach ($body->paragraphs as $paragraph)
{{ $paragraph }}

@endforeach
@foreach ($body->rows as [$label, $value])
{{ $label }}: {{ $value }}
@endforeach
@if ($body->howToRedeem)

Using your points
@foreach ($body->howToRedeem as $line)
- {{ $line }}
@endforeach
@endif

--
You're receiving this because you're a member of our loyalty programme at {{ $body->storeName }}. To stop these emails, ask us at the till.
