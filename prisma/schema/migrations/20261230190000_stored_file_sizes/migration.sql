CREATE TABLE "stored_file_sizes" (
    "id" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL,
    "measured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stored_file_sizes_pkey" PRIMARY KEY ("id")
);
