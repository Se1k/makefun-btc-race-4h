# BTC 4h scalp race bot — trend core + fill-pace engine

Long-only cbBTC bot for `btc-race-4h-20261201-1000`: a selective trend core (90-bar momentum over +80 bps, built in 3 tranches up to 80% of equity, trailing/take/stop exits) does the earning, while a pace engine guarantees the race's 20-fill bar — $100 probe round trips when flat and $150 sell-and-rebuy churn slices when holding, active only during bars 70–228 and only while fills are owed.
