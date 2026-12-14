# GIWA Launch Studio

A token launchpad built on the Ammora SDK (`@ammora-protocol/sdk` 0.4.2) for GIWA Sepolia testnet (chain 91342).
Connect a wallet, create or pick a Config, launch a token, trade its bonding curve and graduate it.
Every transaction is previewed (to, value, data, gas) and only sent after you press Confirm and approve it in your wallet.

## Run it

```powershell
npm install
npm run dev
```

Open the address that `npm run dev` prints (usually http://localhost:5173).

## Build for hosting

```powershell
npm run build
```

The `dist` folder is a plain static site.

## Notes

- Testnet only. No private keys, no `.env` file. Signing happens in your wallet.
- Config #6 is refused, and any Config with a non-zero base migration threshold is refused, because Ammora's docs say graduation can fail on them.
- Sells use an exact-amount approval, never unlimited.

## Try it on testnet (6 steps)
1. Get test ETH from https://faucet.giwa.io (a few thousandths is enough).
2. Connect a test wallet (not your main one) and press "Use GIWA Sepolia".
3. Setup tab: read a Config or make your own.
4. Launch tab: name the token and send the launch.
5. Market tab: buy and sell. Trades show up as markers on the chart.
6. Graduate tab: watch progress. Test Configs often have a huge target.

## Change your links
The GitHub and X links in the footer are in `index.html` (search for `sticker-link`).

## Deploy
`npm run build`, then `vercel --prod --yes` inside the `dist` folder.
