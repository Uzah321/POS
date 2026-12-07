<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * What customers say on the "Scan to rate us" page (the QR code on their
 * receipt): stars, what stood out, a comment, and stars for the shop's best
 * products. One per receipt; the page works without a receipt too.
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::create('customer_feedback', function (Blueprint $table) {
            $table->id();
            $table->foreignId('branch_id')->nullable()->constrained()->nullOnDelete();
            $table->foreignId('sale_id')->nullable()->unique()->constrained()->nullOnDelete();
            $table->unsignedTinyInteger('rating');
            $table->json('tags')->nullable();
            $table->text('comment')->nullable();
            $table->string('name', 80)->nullable();
            $table->string('phone', 30)->nullable();
            $table->json('product_ratings')->nullable();
            // Who sent it, without keeping their IP address: for spotting one phone sending many.
            $table->string('ip_hash', 64)->nullable()->index();
            $table->timestamps();
            $table->index('created_at');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('customer_feedback');
    }
};
