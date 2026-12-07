<?php

namespace Tests\Feature;

use App\Support\ShopTime;
use Tests\TestCase;

/** The time tills set their clocks by, and the shop's time zone. */
class ShopTimeTest extends TestCase
{
    public function test_the_time_endpoint_gives_the_actual_time_and_the_shops_time_zone(): void
    {
        $before = (int) floor(microtime(true) * 1000);
        $response = $this->getJson('/api/time')->assertOk();
        $after = (int) ceil(microtime(true) * 1000);

        $this->assertSame('Africa/Harare', $response->json('timezone'));
        $this->assertGreaterThanOrEqual($before, $response->json('now_ms'));
        $this->assertLessThanOrEqual($after, $response->json('now_ms'));
        $this->assertStringContainsString('no-store', $response->headers->get('Cache-Control'));
    }

    public function test_a_mistyped_time_zone_falls_back_to_harare(): void
    {
        config(['app.business_timezone' => 'Harare']);
        $this->assertSame('Africa/Harare', ShopTime::zone());

        config(['app.business_timezone' => 'Africa/Johannesburg']);
        $this->assertSame('Africa/Johannesburg', ShopTime::zone());
        $this->assertSame('2026-12-07 01:30', ShopTime::local(\Illuminate\Support\Carbon::parse('2026-12-06 23:30', 'UTC'))->format('Y-m-d H:i'));
    }
}
