<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * Loyalty cards and WhatsApp messages.
 *
 * A member can carry a loyalty card: its number is on the customer, and the
 * till finds them by scanning it. No two customers hold the same card — a
 * deleted customer's card can be given out again.
 *
 * Loyalty messages can go by WhatsApp as well as email. Each one is a row in
 * loyalty_notifications saying which way it went (channel); the same event
 * may go both ways, once each. A WhatsApp message keeps the id Meta gave it,
 * so Meta's delivery reports (the webhook) can be matched to it.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('customers', function (Blueprint $table) {
            $table->string('loyalty_card_number', 40)->nullable()->after('loyalty_enrolled_at');
            // The customer agreed to WhatsApp messages; false stops every one (they replied STOP, or asked).
            $table->boolean('loyalty_whatsapp')->default(true)->after('loyalty_emails');
        });
        DB::statement('CREATE UNIQUE INDEX customers_loyalty_card_number_unique ON customers (loyalty_card_number) WHERE loyalty_card_number IS NOT NULL AND deleted_at IS NULL');

        Schema::table('loyalty_notifications', function (Blueprint $table) {
            $table->string('channel', 10)->default('email')->after('event');
            $table->string('phone', 20)->nullable()->after('email');
            $table->string('provider_message_id', 128)->nullable()->after('phone');
            $table->timestamp('delivered_at')->nullable()->after('sent_at');
            $table->timestamp('read_at')->nullable()->after('delivered_at');
            $table->dropUnique(['unique_key']);
        });
        Schema::table('loyalty_notifications', function (Blueprint $table) {
            $table->unique(['unique_key', 'channel']);
            $table->index('provider_message_id');
        });
    }

    public function down(): void
    {
        DB::table('loyalty_notifications')->where('channel', '!=', 'email')->delete();
        Schema::table('loyalty_notifications', function (Blueprint $table) {
            $table->dropUnique(['unique_key', 'channel']);
            $table->dropIndex(['provider_message_id']);
        });
        Schema::table('loyalty_notifications', function (Blueprint $table) {
            $table->dropColumn(['channel', 'phone', 'provider_message_id', 'delivered_at', 'read_at']);
            $table->unique('unique_key');
        });

        DB::statement('DROP INDEX IF EXISTS customers_loyalty_card_number_unique');
        Schema::table('customers', function (Blueprint $table) {
            $table->dropColumn(['loyalty_card_number', 'loyalty_whatsapp']);
        });
    }
};
