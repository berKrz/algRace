ALTER TABLE "processed_events" ALTER COLUMN "consumer" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."consumer";--> statement-breakpoint
CREATE TYPE "public"."consumer" AS ENUM('settler');--> statement-breakpoint
ALTER TABLE "processed_events" ALTER COLUMN "consumer" SET DATA TYPE "public"."consumer" USING "consumer"::"public"."consumer";