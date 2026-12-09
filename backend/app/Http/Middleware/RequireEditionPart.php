<?php

namespace App\Http\Middleware;

use App\Support\Edition;
use Closure;
use Illuminate\Http\Request;

/**
 * `edition:<part>` on a route: refused on a Nexa site when <part> is one of
 * Core's own (Edition::CORE_ONLY). The menu hides these already; this stops
 * anyone reaching them by typing the address or calling the API.
 */
class RequireEditionPart
{
    public function handle(Request $request, Closure $next, string $part)
    {
        if (! Edition::allows($part)) {
            return response()->json(Edition::refusal(), 403);
        }

        return $next($request);
    }
}
