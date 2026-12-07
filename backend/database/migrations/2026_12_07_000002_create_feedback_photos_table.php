<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * The shop's own photos on its "Scan to rate us" page (Settings > Customer
 * Feedback): a slideshow behind the heading and a strip to swipe through.
 * Stored inline like product pictures, and served as image files.
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::create('feedback_photos', function (Blueprint $table) {
            $table->id();
            $table->longText('image');
            $table->unsignedInteger('sort_order')->default(0);
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('feedback_photos');
    }
};
