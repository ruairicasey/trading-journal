CREATE TABLE `ctrader_orders` (
	`ctid` integer NOT NULL,
	`order_id` integer NOT NULL,
	`position_id` integer,
	`order_type` integer,
	`order_status` integer,
	`closing` integer DEFAULT false NOT NULL,
	`time` integer NOT NULL,
	`execution_price` real,
	`stop_price` real,
	`limit_price` real,
	`stop_loss` real,
	`take_profit` real,
	`relative_stop_loss` integer,
	`relative_take_profit` integer,
	`raw` text NOT NULL,
	PRIMARY KEY(`ctid`, `order_id`)
);
--> statement-breakpoint
CREATE INDEX `ctrader_orders_position_idx` ON `ctrader_orders` (`ctid`,`position_id`);--> statement-breakpoint
CREATE TABLE `ctrader_positions_read` (
	`ctid` integer NOT NULL,
	`position_id` integer NOT NULL,
	`read_through` integer,
	`tried_at` integer NOT NULL,
	`error` text,
	PRIMARY KEY(`ctid`, `position_id`)
);
