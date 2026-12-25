import gzip,json,glob,subprocess,sys,os
KIT="kits/unpacked/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-kit/dataset/bars"
data={}
for f in sorted(glob.glob(KIT+"/*.gz")):
    sym=os.path.basename(f).split(".")[0]
    data[sym]=[json.loads(l) for l in gzip.open(f,'rt')]
syms=list(data); N=min(len(v) for v in data.values())
# price_scale/qty_scale unknown; choose price_scale=9? closes ~1e9 => price ~1.0 ; qty_scale=6, quote_scale=6
# value = qty*price*10^6/10^(6+9)= qty*price/1e9 ; buy notional N units (micro) -> qty = N*1e9/price /1e6? solve value=N => qty=N*1e9/price
def simulate(botdir,start=0,length=72):
    p=subprocess.Popen(["node",os.path.join(botdir,"main.ts")],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    def send(o): p.stdin.write(json.dumps(o)+"\n"); p.stdin.flush()
    send({"type":"hello","protocol":"agent-fun/bars-replay/v1","seed":"1",
      "symbols":[{"symbol":s,"mint":"So11111111111111111111111111111111111111112","price_scale":9,"qty_scale":6} for s in syms],
      "capital":{"quote":"USDC","quote_scale":6,"quote_units":"10000000000"},"bar_interval":"1h","first_close_ms":0,
      "caps":{"max_open_positions":10,"max_orders_per_bar":16,"max_weight_bps":2500,"shorts":False,"leverage":False},
      "fees":{"fee_bps":10,"slippage_bps":5,"min_notional_quote_units":"1000000"},"latency_bars":1})
    cash=10_000_000_000; pos={}; pending=[]; trades=0; peak=cash; maxdd=0
    for seq in range(length):
        t=start+seq; fills=[]
        for o in pending:
            price=int(data[o["symbol"]][t]["o"])
            if o["side"]=="buy":
                amt=int(o["notional_quote_units"])
                if amt<=cash:
                    fee=amt*15//10000; qty=(amt-fee)*10**9//price
                    q,c=pos.get(o["symbol"],(0,0)); pos[o["symbol"]]=(q+qty,c+amt); cash-=amt; trades+=1
                    fills.append({"client_id":o["client_id"],"symbol":o["symbol"],"side":"buy","status":"filled","reason":None,"decided_bar":seq-1,"fill_bar":seq,"price":str(price),"qty":str(qty),"notional_quote_units":str(amt),"fee_quote_units":str(fee)})
            else:
                q,c=pos.get(o["symbol"],(0,0)); qty=min(int(o["qty"]),q)
                if qty>0:
                    gross=qty*price//10**9; fee=gross*15//10000; cash+=gross-fee; trades+=1
                    if qty>=q: pos.pop(o["symbol"],None)
                    else: pos[o["symbol"]]=(q-qty,c*(q-qty)//q)
                    fills.append({"client_id":o["client_id"],"symbol":o["symbol"],"side":"sell","status":"filled","reason":None,"decided_bar":seq-1,"fill_bar":seq,"price":str(price),"qty":str(qty),"notional_quote_units":str(gross),"fee_quote_units":str(fee)})
        pending=[]
        equity=cash+sum(q*int(data[s][t]["c"])//10**9 for s,(q,c) in pos.items())
        peak=max(peak,equity); maxdd=max(maxdd,1-equity/peak)
        send({"type":"batch","seq":seq,"t":t*3600000,
          "bars":[{"symbol":s,"t":t*3600000,"o":data[s][t]["o"],"h":data[s][t]["h"],"l":data[s][t]["l"],"c":data[s][t]["c"],"v":None,"o_depth":data[s][t]["o_depth"],"c_depth":data[s][t]["c_depth"]} for s in syms],
          "fills":fills,
          "account":{"cash_quote_units":str(cash),"positions":[{"symbol":s,"qty":str(q),"cost_quote_units":str(c)} for s,(q,c) in pos.items()],"equity_quote_units":str(equity)}})
        line=p.stdout.readline()
        assert line, "no reply"
        reply=json.loads(line); assert reply["seq"]==seq and reply["type"]=="reply"
        ids=[o["client_id"] for o in reply["orders"]]; assert len(ids)==len(set(ids))
        pending=reply["orders"]
    t=start+length-1
    final=cash+sum(q*int(data[s][t]["c"])//10**9 for s,(q,c) in pos.items())
    send({"type":"done","seq":length,"reason":"end_of_data","account":{"cash_quote_units":str(cash),"positions":[],"equity_quote_units":str(final)}})
    p.stdin.close(); p.wait(timeout=10)
    return final/1e10-1, trades, maxdd

for bot in ["sol-hourly-defensive","sol-1h-wave2"]:
    for start,length in [(0,72),(32,72),(0,136)]:
        r,tr,dd=simulate(bot,start,length)
        print(bot,f"start={start} len={length} return={r*100:.2f}% trades={tr} maxDD={dd*100:.2f}%")
    # determinism
    a=simulate(bot,0,72); b=simulate(bot,0,72); assert a==b; print(bot,"deterministic OK")
