# 路线高程/坡度实测脚本（2026-12-03 调研用）：输入 BRouter GeoJSON，按 10 m 重采样，对比 SRTM 与 AWS Terrarium z14 的累计爬升和坡度噪声。用法：python3 -I route_probe.py route.geojson

import json,math,zlib,struct,urllib.request,sys,os
Z=14
cache={}
def png_rgb(b):
    assert b[:8]==b'\x89PNG\r\n\x1a\n'
    p=8;idat=b'';
    while p<len(b):
        n=struct.unpack('>I',b[p:p+4])[0];t=b[p+4:p+8];d=b[p+8:p+8+n];p+=12+n
        if t==b'IHDR':w,h,bd,ct=struct.unpack('>IIBB',d[:10])
        elif t==b'IDAT':idat+=d
    bpp={2:3,6:4}[ct];raw=zlib.decompress(idat);st=w*bpp;rows=[];prev=bytearray(st);o=0
    for y in range(h):
        f=raw[o];o+=1;line=bytearray(raw[o:o+st]);o+=st
        for x in range(st):
            a=line[x-bpp] if x>=bpp else 0;bb=prev[x];c=prev[x-bpp] if x>=bpp else 0
            if f==1:line[x]=(line[x]+a)&255
            elif f==2:line[x]=(line[x]+bb)&255
            elif f==3:line[x]=(line[x]+(a+bb)//2)&255
            elif f==4:
                pa,pb,pc=abs(bb-c),abs(a-c),abs(a+bb-2*c)
                pr=a if pa<=pb and pa<=pc else (bb if pb<=pc else c);line[x]=(line[x]+pr)&255
        rows.append(line);prev=line
    return w,bpp,rows
def tile(x,y):
    k=(x,y)
    if k not in cache:
        fn=f'/tmp/vr-tiles-t_{Z}_{x}_{y}.png'
        if not os.path.exists(fn):
            urllib.request.urlretrieve(f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z}/{x}/{y}.png',fn)
        cache[k]=png_rgb(open(fn,'rb').read())
    return cache[k]
def elev(lon,lat):
    n=2**Z;fx=(lon+180)/360*n;la=math.radians(lat);fy=(1-math.log(math.tan(la)+1/math.cos(la))/math.pi)/2*n
    def px(gx,gy):
        x,y=int(gx//256),int(gy//256);w,bpp,rows=tile(x,y);r=rows[int(gy)%256];i=(int(gx)%256)*bpp
        return r[i]*256+r[i+1]+r[i+2]/256-32768
    gx,gy=fx*256-0.5,fy*256-0.5;x0,y0=math.floor(gx),math.floor(gy);dx,dy=gx-x0,gy-y0
    return (px(x0,y0)*(1-dx)*(1-dy)+px(x0+1,y0)*dx*(1-dy)+px(x0,y0+1)*(1-dx)*dy+px(x0+1,y0+1)*dx*dy)
def hav(a,b):
    R=6371000;p1,p2=math.radians(a[1]),math.radians(b[1]);dp=p2-p1;dl=math.radians(b[0]-a[0])
    return 2*R*math.asin(math.sqrt(math.sin(dp/2)**2+math.cos(p1)*math.cos(p2)*math.sin(dl/2)**2))
c=json.load(open(sys.argv[1]))['features'][0]['geometry']['coordinates']
# resample every 10 m
pts=[c[0]];dist=[0];acc=0;S=10
for a,b in zip(c,c[1:]):
    d=hav(a,b);
    while acc+d>=S and d>0:
        t=(S-acc)/d;a=[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];d=hav(a,b);pts.append(a);dist.append(dist[-1]+S);acc=0
    acc+=d
def stats(name,e):
    asc=sum(max(0,e[i+1]-e[i]) for i in range(len(e)-1))
    g=[(e[min(i+10,len(e)-1)]-e[i])/((min(i+10,len(e)-1)-i)*S)*100 for i in range(0,len(e)-1)]  # 100 m grade
    g1=[(e[i+1]-e[i])/S*100 for i in range(len(e)-1)]  # 10 m grade
    print(f'{name:22s} 爬升 {asc:6.0f} m | 10m坡度 max {max(g1):5.1f}% min {min(g1):6.1f}% >25%点数 {sum(abs(x)>25 for x in g1):4d} | 100m坡度 max {max(g):5.1f}%')
def smooth(e,win):
    h=win//2;return [sum(e[max(0,i-h):i+h+1])/len(e[max(0,i-h):i+h+1]) for i in range(len(e))]
print(f'长度 {dist[-1]/1000:.2f} km, 采样 {len(pts)} 点')
eb=[p[2] for p in pts];stats('BRouter自带(SRTM)',eb)
et=[elev(p[0],p[1]) for p in pts];stats('Terrarium z14 原始',et)
for w in (5,15,31):stats(f'Terrarium 平滑 {w*S}m',smooth(et,w))
print('起点/终点海拔 terrarium',round(et[0]),round(et[-1]))
