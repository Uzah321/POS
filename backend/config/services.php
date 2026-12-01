<?php

return [

    /*
    |--------------------------------------------------------------------------
    | Third Party Services
    |--------------------------------------------------------------------------
    |
    | This file is for storing the credentials for third party services such
    | as Mailgun, Postmark, AWS and more. This file provides the de facto
    | location for this type of information, allowing packages to have
    | a conventional file to locate the various service credentials.
    |
    */

    'postmark' => [
        'key' => env('POSTMARK_API_KEY'),
    ],

    'resend' => [
        'key' => env('RESEND_API_KEY'),
    ],

    'ses' => [
        'key' => env('AWS_ACCESS_KEY_ID'),
        'secret' => env('AWS_SECRET_ACCESS_KEY'),
        'region' => env('AWS_DEFAULT_REGION', 'us-east-1'),
    ],

    // ZIMRA fiscalisation through the GoFiscal engine. The API key is set per
    // site in Settings › ZIMRA Fiscalisation and kept encrypted in the
    // database (App\Services\GoFiscal\GoFiscalClient), never sent to a browser.
    'gofiscal' => [
        'url' => env('GOFISCAL_URL', 'https://api.gofiscal.app'),
    ],

    // Loyalty messages through Meta's WhatsApp Cloud API. The number, account
    // and token are set per site on Settings > WhatsApp (App\Support\WhatsApp\WhatsAppCloud).
    'whatsapp' => [
        'url' => env('WHATSAPP_API_URL', 'https://graph.facebook.com'),
        'version' => env('WHATSAPP_API_VERSION', 'v23.0'),
    ],

    'slack' => [
        'notifications' => [
            'bot_user_oauth_token' => env('SLACK_BOT_USER_OAUTH_TOKEN'),
            'channel' => env('SLACK_BOT_USER_DEFAULT_CHANNEL'),
        ],
    ],

];
