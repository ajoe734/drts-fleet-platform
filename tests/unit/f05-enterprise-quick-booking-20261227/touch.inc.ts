
import {createRequire} from 'node:module'
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {OwnedMobilityController} from '../../../../apps/api/src/modules/owned-mobility/owned-mobility.controller'
import {TenantPartnerController} from '../../../../apps/api/src/modules/tenant-partner/tenant-partner.controller'
import {deepToSnakeCase} from '../../../../apps/api/src/common/snake-case.interceptor'
const req=createRequire(resolve('apps/api/package.json'))
const {chromium}=req('@playwright/test')
const esbuild=req(process.env.TEST_ESBUILD!)
const log=(...xs:any[])=>appendFileSync('trace',xs.map(x=>JSON.stringify(x)).join(' ')+'\n')
const web=resolve('apps/enterprise-dispatch-web')
const base='https://enterprise.r22.test'
const digest=x=>createHash('sha256').update(x).digest('hex')
const preview={quota:null,fare:null,decision:null,impact:null}
const server={
 'next/headers':'export const cookies=async()=>({get:()=>undefined})',
 'server-locale':'export const getServerLocale=async()=>"zh"',
 'enterprise-session.server':'export const ENTERPRISE_TENANT_SESSION_COOKIE="test";export const resolveEnterpriseSessionContext=async()=>window.F.session;export const loadEnterpriseShellSessionContext=async()=>window.F.session;export const verifyEnterpriseTenantSession=async()=>({session:window.F.session})',
}
async function bundle(){
 const contents=[
 'import React from "react"',
 'import {createRoot} from "react-dom/client"',
 'import {AppRouterContext} from "next/dist/shared/lib/app-router-context.shared-runtime"',
 'import {PathnameContext,SearchParamsContext} from "next/dist/shared/lib/hooks-client-context.shared-runtime"',
 'import HomePage from "./app/page"',
 'import TripPage from "./app/trip/page"',
 'import HistoryPage from "./app/bookings/page"',
 'import DetailPage from "./app/bookings/[bookingId]/page"',
 'import NewPage from "./app/bookings/new/page"',
 'import ReviewPage from "./app/bookings/review/page"',
 'import Layout from "./app/layout"',
 'const router={back:()=>history.back(),forward:()=>history.forward(),prefetch:async()=>{},push:path=>location.assign(path),replace:path=>location.replace(path),refresh:()=>{}}',
 'const query=new URLSearchParams(location.search)',
 'async function mount(){',
 'const Page=location.pathname==="/"?HomePage:location.pathname==="/trip"?TripPage:location.pathname==="/bookings"?HistoryPage:location.pathname.endsWith("/review")?ReviewPage:location.pathname.endsWith("/new")?NewPage:DetailPage',
 'const content=await Page({params:Promise.resolve({bookingId:location.pathname.split("/").at(-1)}),searchParams:Promise.resolve(Object.fromEntries(query))}); const layout=await Layout({children:content}); const tree=layout.props.children.props.children',
 'createRoot(document.body).render(<AppRouterContext.Provider value={router}><PathnameContext.Provider value={location.pathname}><SearchParamsContext.Provider value={query}>{tree}</SearchParamsContext.Provider></PathnameContext.Provider></AppRouterContext.Provider>)',
 '}',
 'mount().catch(e=>{console.error(e.message);throw e})',
 ].join('\n')
 const out=await esbuild.build({stdin:{loader:'tsx',resolveDir:web,contents},bundle:true,write:false,platform:'browser',format:'iife',target:'es2022',jsx:'automatic',logLevel:'silent',loader:{'.css':'empty'},
    alias:{'@':web,'@drts/api-client':resolve('packages/api-client/src/index.ts'),'@drts/contracts':resolve('packages/contracts/src/index.ts'),'@drts/ui-web':resolve('packages/ui-web/src/index.tsx'),'@drts/ui-web/canvas-tokens':resolve('packages/ui-web/src/canvas-tokens.ts'),'@drts/ui-tokens':resolve('packages/ui-tokens/src/index.ts')},
    define:{'process.env.NODE_ENV':'"production"'},
    banner:{js:'var process={browser:true,env:{NODE_ENV:"production",DRTS_ENV:"test"}};'},
    plugins:[{name:'isolated-boundaries',setup(b){
     b.onResolve({filter:/^(next\/headers|.*\/lib\/(enterprise-session\.server|server-locale))$/},a=>({path:a.path==='next/headers'?a.path:a.path.split('/').pop(),namespace:'boundary'}))
     b.onLoad({filter:/.*/,namespace:'boundary'},a=>({resolveDir:web,contents:server[a.path]}))
    }}]})
 return {js:out.outputFiles[0].text,css:['app/globals.css','components/booking-form/enterprise-booking-form-accessibility.css'].map(f=>readFileSync(resolve(web,f),'utf8')).join('\n')}
}

it('R22 trusted touchscreen input with same-record tenant controller readbacks',async()=>{
 const app=await bundle()
 const {service:s,tenantPartnerService:t}=createQuotaHarness(TENANT_ID,{bookingCountLimit:5})
 const tenantId=TENANT_ID
 const who:any={actorType:"tenant_admin",actorId:"mobile-synthetic",realm:"tenant",roleFamilies:["tenant"],roles:["tenant_admin"],tenantId}
 const c=new TenantPartnerController(t,undefined as never,s,undefined as never,undefined as never)
 const b=new OwnedMobilityController(s,undefined as never)
 const session={status:'authenticated',tenantName:'企業測試組',tenantId,userName:'測試主管',userRole:'tenant_admin',quota:{status:'unavailable'},accessToken:''}
 const outside:any[]=[],errors:any[]=[],calls:any[]=[],touch:any[]=[],observed:any[]=[]
 const day=new Date(Date.now()+3*86400000).toISOString().slice(0,10)
 const cmd={businessDispatchSubtype:'enterprise_dispatch',reservationWindowStart:day+'T05:00:00.000Z',reservationWindowEnd:day+'T06:00:00.000Z',
  passenger:{name:'行動企業乘客',phone:'0900000011'},bookedBy:{name:'行動企業代訂人'},pickup:{address:'新北市測試上車點'},dropoff:{address:'臺北市測試下車點'}}
 const order=await s.createTenantBooking(cmd as never,tenantId,who,'r22-order')
 const id=order.bookingId,hash=digest(id)
 const initial=(await b.getTenantBooking(id,tenantId,'r')).data
 expect(initial.status).toBe('active');expect(new Date(initial.modifiableUntil!).getTime()).toBeGreaterThan(Date.now())
 const snap=async(stage:string)=>{
  const view=(await b.getTenantBooking(id,tenantId,'r')).data
  expect(view.bookingId).toBe(id)
  expect(view.orderId).toBe(order.orderId)
  observed.push({stage,booking:digest(view.bookingId),order:digest(view.orderId),status:view.status,pickup:view.pickup.address})
  return view
 }
 await snap('before')
 const html='<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1"><style>'+app.css+'</style><script>window.F='+JSON.stringify({session})+'</script></head><body><script src="/app.js"></script></body></html>'
 const browser=await chromium.launch({headless:true,timeout:16000,args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']})
 let closed=false
 try{
  const ctx=await browser.newContext({serviceWorkers:'block',locale:'zh-TW',timezoneId:'Asia/Taipei',viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const page=await ctx.newPage()
  page.on('pageerror',(e:any)=>{errors.push(e.name);log('page error',String(e.stack).slice(0,260))})
  page.setDefaultTimeout(4900)
  await ctx.route('**/*',async(route:any)=>{
   const req=route.request()
   const u=new URL(req.url()),p=u.pathname,m=req.method()
   if(u.origin===base){
    if(['/','/trip','/bookings','/bookings/new','/bookings/review','/bookings/'+id].includes(p))return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
    if(p==='/app.js')return route.fulfill({contentType:'application/javascript',body:app.js})
    if(p==='/control-plane-proxy/health')return route.fulfill({json:{status:'ok'}})
    if(p==='/bookings/preview'&&m==='POST')return route.fulfill({json:preview})
    if(p.startsWith('/control-plane-proxy/api/tenant/')){
     const k=p.slice('/control-plane-proxy/api/tenant/'.length),action=k.replace(id,'{id}')
     try {
      expect(req.headers()['x-tenant-id']).toBe(tenantId)
      let out:any
      if(k==='dashboard')out=await c.getTenantDashboard(tenantId,'home')
      else if(k==='passengers')out=await c.listPassengers(tenantId,'read',who)
      else if(k==='addresses')out=await c.listAddresses(tenantId,'read',who)
      else if(k==='cost-centers')out=await c.listCostCenters(u.searchParams.get('activeOnly')??undefined,undefined,undefined,tenantId,'read',who)
      else if(k==='bookings'&&m==='GET')out=await b.listTenantBookings(Object.fromEntries(u.searchParams) as never,who,tenantId,'list')
      else if(k==='bookings/'+id&&m==='GET')out=await b.getTenantBooking(id,tenantId,'read')
      else if(k==='bookings/'+id&&m==='PUT')out=await b.updateTenantBooking(id,req.postDataJSON(),who,tenantId,'update')
      else if(k==='bookings/'+id+'/cancel'&&m==='POST')out=await b.cancelTenantBooking(id,req.postDataJSON(),tenantId,'cancel')
      if(out){
       calls.push({action,m,status:out.data?.status,record:out.data?.bookingId?digest(out.data.bookingId):undefined})
       log('api',m,action,out.data?.status??'ok')
       return route.fulfill({json:deepToSnakeCase(out)})
      }
     }catch(e:any){log('error',e.code??e.message);errors.push(e.code??e.name);return route.fulfill({status:422,json:{error:e.code??e.name}})}
    }
   }
   outside.push(u.origin+p);log('outside',p);return route.abort()
  })
  const cdp=await ctx.newCDPSession(page)
  async function swipe(x0:number,y0:number,x1:number,y1:number){
   const t=async(type:string,x:number,y:number)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x,y,id:0}]})
   await t('touchStart',x0,y0)
   for(let i=1;i<=8;i++){
    await t('touchMove',x0+(x1-x0)*i/8,y0+(y1-y0)*i/8)
    await page.waitForTimeout(24)
   }
   await page.waitForTimeout(135)
   await t('touchEnd',x1,y1)
   await page.waitForTimeout(160)
  }
  const target=async(el:any,stage:string,doTap=true)=>{
   await el.waitFor()
   const locate=async()=>el.evaluate((n:any)=>{
    const r=n.getBoundingClientRect(),clip=n.closest('article,section')
    const left=Math.max(0,r.left),right=Math.min(innerWidth,r.right)
    const x=Math.round((left+right)/2),y=Math.round(r.top+r.height/2)
    const visiblePixels=Math.max(0,Math.round(right-left))
    const hit=visiblePixels>0&&n.contains(document.elementFromPoint(x,y))
    return {x,y,from:Math.round(r.x),end:Math.round(r.right),visiblePixels,hit,bodyLeft:document.body.scrollLeft,bodyScroll:document.body.scrollWidth,documentScroll:document.documentElement.scrollWidth,clip:clip&&clip.offsetWidth,disabled:n.disabled===true||n.getAttribute('aria-disabled')==='true'}
   })
   let rect=await locate()
   for(let i=0;i<10&&(rect.y>782||rect.y<235);i++){
    if(rect.y>782)await swipe(167,750,167,286)
    else await swipe(167,296,167,703)
    rect=await locate()
   }
   const point={stage,...rect,tapped:doTap&&rect.hit&&!rect.disabled}
   log('probe',stage,point.from,point.end,point.y,point.hit,point.bodyLeft,point.disabled)
   touch.push(point)
   if(point.tapped)await page.touchscreen.tap(point.x,point.y)
   return point
  }
  const detail=page.getByTestId('enterprise-booking-detail-id')
  const cancel=page.getByTestId('enterprise-booking-cancel')
  const edit=page.locator('main a[href^="/bookings/new?"]')
  const home=async()=>{await page.goto(base+'/');await page.getByTestId('enterprise-home-upcoming-'+id).waitFor()}
  const check=async()=>{
   await detail.waitFor()
   expect(await detail.textContent()).toBe(id)
  }
  const list=async()=>{
   await home()
   const menu=await target(page.locator('header a[href="/bookings"]'),'header history')
   expect(menu.tapped).toBe(true)
   const row=await target(page.getByTestId('enterprise-booking-row-'+id),'history row')
   expect(row.tapped).toBe(true)
   await check()
  }
  await home()
  const quick=page.locator('main a[href^="/bookings/new"]').nth(2)
  await target(quick,'quick delegate before swipe',false)
  await swipe(362,555,32,555)
  await target(quick,'quick delegate after swipe',false)
  const create=await target(page.locator('main a[href^="/bookings/new"]').first(),'general new')
  expect(create.tapped).toBe(true)
  const field=(key:string)=>page.locator('#enterprise-booking-'+key)
  await field('date').waitFor()
  expect(await field('passenger-mode-self').isChecked()).toBe(true)
  const toggle=await target(page.locator('label[for="enterprise-booking-passenger-mode-other"]'),'manual delegate')
  expect(toggle.tapped).toBe(true)
  expect(await field('passenger-mode-other').isChecked()).toBe(true)
  const flight=await target(field('flight'),'manual airport field')
  expect(flight.tapped).toBe(true)
  await page.keyboard.insertText('VM1227')
  expect(await field('flight').inputValue()).toContain('VM1227')
  await home()
  const opened=await target(page.getByTestId('enterprise-home-upcoming-'+id),'home upcoming')
  expect(opened.tapped).toBe(true)
  await check()
  await target(edit,'detail edit available',false)
  await target(cancel,'detail cancel available',false)
  await list()
  const start=await target(edit,'edit')
  if(!start.tapped){
    await swipe(370,450,40,450)
    await target(edit,'edit after swipe',false)
    log('indirect','keyboard fallback edit')
    await edit.focus();await page.keyboard.press('Enter')
  }
  await field('pickup').waitFor()
  expect(await field('pickup').inputValue()).toBe(initial.pickup.address)
  const pickup=await target(field('pickup'),'pickup')
  expect(pickup.tapped).toBe(true)
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText('新北市更新後上車點')
  const review=await target(page.locator('a[data-drt-intent="enterprise-review"]'),'review')
  expect(review.tapped).toBe(true)
  const confirm=await target(page.locator('[data-testid="enterprise-booking-submit"][data-ready="true"]'),'submit update')
  expect(confirm.tapped).toBe(true)
  await check()
  const updated=await snap('updated')
  expect(updated.pickup.address).toBe('新北市更新後上車點')
  await page.reload();await check()
  expect((await page.locator('main').innerText()).includes(updated.pickup.address)).toBe(true)
  const end=await target(cancel,'cancel')
  if(!end.tapped){
    await swipe(370,450,40,450)
    await target(cancel,'cancel after swipe',false)
    log('indirect','keyboard fallback cancel')
    await cancel.focus();await page.keyboard.press('Enter')
  }
  await page.waitForFunction(()=>document.querySelector('[data-testid="enterprise-booking-cancel"]')?.disabled===true&&document.querySelector('main a[href^="/bookings/new?"]')?.getAttribute('aria-disabled')==='true')
  await page.reload();await check()
  expect(await cancel.isDisabled()).toBe(true)
  expect((await snap('after reload')).status).toBe('cancelled')
  await ctx.close()
 } finally{
  await browser.close()
  closed=!browser.isConnected()
 }
 expect(errors).toEqual([]);expect(outside).toEqual([])
 writeFileSync('touch.json',JSON.stringify({closed,errors,outside,chromium:browser.version(),booking:hash,bundle:digest(app.js),calls,touch,observed}))
})
