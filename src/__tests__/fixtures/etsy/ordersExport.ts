/**
 * Phase 0's test export of Etsy Orders, plus a `Currency` column. 1003 was
 * partly refunded to 12.00; with shipping and tax in the order, its reduced
 * item total is unknown, so it waits for review
 */
export const ETSY_CSV = `Sale Date,Order ID,Buyer User ID,Coupon Code,Coupon Details,Currency,Order Value,Discount Amount,Shipping,Sales Tax,Order Total,Adjusted Order Total
11/01/26,1001,b1,JANE10,"10% off, all items",USD,30.00,3.00,5.00,2.00,34.00,
11/20/26,1002,b2,jane10,"10% off, all items",USD,50.00,5.00,5.00,3.00,53.00,
11/05/26,1003,b3,JANE10,"10% off, all items",USD,20.00,2.00,5.00,1.00,24.00,12.00
11/02/26,1004,b4,,,USD,40.00,0.00,5.00,2.00,47.00,
11/03/26,1005,b5,OTHER,"5% off",USD,10.00,0.50,0.00,0.00,9.50,
`;

/**
 * Etsy Orders export with the buyer columns Etsy includes (names and an
 * address, which must never be stored or returned), phase 0's rows, and a
 * partially refunded order (1006) that the order sync also pulled
 */
export const ETSY_ORDERS_WITH_BUYERS = `Sale Date,Order ID,Buyer User ID,Full Name,First Name,Last Name,Street 1,Ship City,Coupon Code,Coupon Details,Currency,Order Value,Discount Amount,Shipping,Sales Tax,Order Total,Adjusted Order Total
11/01/26,1001,b1,Wilhelmina Quartz,Wilhelmina,Quartz,1 Elm St,Duluth,JANE10,"10% off, all items",USD,30.00,3.00,5.00,2.00,34.00,
11/20/26,1002,b2,Bartholomew Finch,Bartholomew,Finch,2 Oak St,Ely,jane10,"10% off, all items",USD,50.00,5.00,5.00,3.00,53.00,
11/05/26,1003,b3,Cordelia Vance,Cordelia,Vance,3 Ash St,Mora,JANE10,"10% off, all items",USD,20.00,2.00,5.00,1.00,24.00,12.00
11/02/26,1004,b4,Desmond Hale,Desmond,Hale,4 Fir St,Hibbing,,,USD,40.00,0.00,5.00,2.00,47.00,
11/03/26,1005,b5,Evangeline Moss,Evangeline,Moss,5 Bay St,Tower,OTHER,"5% off",USD,10.00,0.50,0.00,0.00,9.50,
11/22/26,1006,b6,Florian Ashby,Florian,Ashby,6 Yew St,Grand Marais,JANE10,"10% off, all items",USD,60.00,6.00,5.00,3.00,62.00,
`;

/** Buyer names and addresses in ETSY_ORDERS_WITH_BUYERS */
export const BUYER_DETAILS = [
  "Wilhelmina",
  "Quartz",
  "Bartholomew",
  "Finch",
  "Cordelia",
  "Vance",
  "Desmond",
  "Evangeline",
  "Florian",
  "Ashby",
  "Elm St",
  "Grand Marais",
];
