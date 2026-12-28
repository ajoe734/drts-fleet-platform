/* eslint-disable @typescript-eslint/no-require-imports */
/* global document, window, location, innerHeight, innerWidth, getComputedStyle, requestAnimationFrame */
const assert = require('node:assert/strict')
const {writeFileSync,readFileSync,mkdirSync}=require('node:fs')
const {resolve}=require('node:path')
const {createHash}=require('node:crypto')
const {chromium}=require('@playwright/test')
const esbuild=require(process.env.TEST_ESBUILD)
const web=resolve(process.env.F05_WEB_ROOT||'apps/enterprise-dispatch-web')
const base='https://enterprise.r22.test'
const digest=x=>createHash('sha256').update(x).digest('hex')
const evidenceDir=resolve(process.env.F05_EVIDENCE_DIR||'.local/f05-enterprise-quick-booking')
mkdirSync(evidenceDir,{recursive:true})
const session={status:'authenticated',tenantName:'企業測試組',tenantId:'mobile-isolated',userName:'測試主管',userRole:'tenant_admin',quota:{status:'unavailable'}}
const upcoming={bookingId:"mobile-trip-1",orderId:"mobile-order-1",status:"assigned",passengerName:"測試乘客",pickupAddress:"新北市測試上車點",dropoffAddress:"臺北市測試下車點",reservationWindowStart:"2026-12-30T03:30:00.000Z"}
const trip={...upcoming,status:"active",orderStatus:upcoming.status,pickup:{address:upcoming.pickupAddress},dropoff:{address:upcoming.dropoffAddress},passenger:{name:upcoming.passengerName}}
const summary={periodMonth:"2026-12",costCenterWarnings:[],pendingApprovalCount:1,completedTripCount:3,upcomingBookings:[upcoming]}
const preview={quota:null,fare:null,decision:null,impact:null}
const centres=[{activeFlag:true,costCenterId:'r22-cost',code:'CC-R22',name:'行動預約測試'}]
const server={
 'next/headers':'export const cookies=async()=>({get:()=>undefined})',
 'server-locale':'export const getServerLocale=async()=>"zh"',
 'enterprise-session.server':'export const ENTERPRISE_TENANT_SESSION_COOKIE="test";export const resolveEnterpriseSessionContext=async()=>window.F.session;export const loadEnterpriseShellSessionContext=async()=>window.F.session;export const verifyEnterpriseTenantSession=async()=>({session:window.F.session})',
 'api-client':'export const ENTERPRISE_DISPATCH_CANCELLATION_REASON="other";export const createEnterpriseDispatchSessionClient=()=>({getBookingDirectory:async()=>({passengers:[],addresses:[],costCenters:window.F.centres}),listCostCenters:async()=>window.F.centres,getBookingPolicyPreview:async()=>window.F.preview});export * from "./lib/enterprise-trip-status";export * from "./lib/enterprise-booking-search";export const getEnterpriseDispatchTenantClient=()=>({getDashboardSummary:async()=>window.F.summary,listBookings:async()=>[window.F.trip],getBooking:async id=>{if(id!==window.F.trip.bookingId)throw Error("unexpected booking id");return window.F.trip}})' 
}
async function bundle(){
 const contents=[
 'import React from "react"',
 'import {createRoot} from "react-dom/client"',
 'import {AppRouterContext} from "next/dist/shared/lib/app-router-context.shared-runtime"',
 'import {PathnameContext,SearchParamsContext} from "next/dist/shared/lib/hooks-client-context.shared-runtime"',
 'import HomePage from "./app/page"',
 'import TripPage from "./app/trip/page"',
 'import DetailPage from "./app/bookings/[bookingId]/page"',
 'import NewPage from "./app/bookings/new/page"',
 'import ReviewPage from "./app/bookings/review/page"',
 'import Layout from "./app/layout"',
 'const router={back:()=>history.back(),forward:()=>history.forward(),prefetch:async()=>{},push:path=>location.assign(path),replace:path=>location.replace(path),refresh:()=>location.reload()}',
 'const query=new URLSearchParams(location.search)',
 'async function mount(){',
 'const Page=location.pathname==="/"?HomePage:location.pathname==="/trip"?TripPage:location.pathname.startsWith("/bookings/")&&!location.pathname.endsWith("/new")&&!location.pathname.endsWith("/review")?DetailPage:location.pathname.endsWith("/review")?ReviewPage:NewPage',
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
     b.onResolve({filter:/^(next\/headers|.*\/lib\/(api-client|enterprise-session\.server|server-locale))$/},a=>({path:a.path==='next/headers'?a.path:a.path.split('/').pop(),namespace:'boundary'}))
     b.onLoad({filter:/.*/,namespace:'boundary'},a=>({resolveDir:web,contents:server[a.path]}))
    }}]})
 return {js:out.outputFiles[0].text,css:['app/globals.css','components/booking-form/enterprise-booking-form-accessibility.css'].map(f=>readFileSync(resolve(web,f),'utf8')).join('\n')}
}
async function main(){
 const app=await bundle()
 const outside=[],errors=[],runs=[]
 const browser=await chromium.launch({headless:true,timeout:17000,args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']})
 let closed=false
 try {
 for(const [width,height] of [[390,844],[768,1024],[1440,1000]]){
  const ctx=await browser.newContext({serviceWorkers:'block',locale:'zh-TW',timezoneId:'Asia/Taipei',viewport:{width,height},isMobile:width<800,hasTouch:width<800})
  const page=await ctx.newPage()
  page.setDefaultTimeout(5200)
  page.on('pageerror',e=>{console.log('pageerror',String(e.stack).slice(0,320));errors.push(e.name)})
  let previews=0
  await ctx.route('**/*',async route=>{
   const u=new URL(route.request().url())
   if(u.origin===base){
    if(['/','/trip','/bookings/new','/bookings/review','/bookings/mobile-trip-1'].includes(u.pathname)){
      const data=JSON.stringify({centres,session,preview,trip,summary:u.searchParams.has('empty')?{...summary,upcomingBookings:[]}:summary})
      const html='<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1"><style>'+app.css+'</style><script>window.F='+data+'</script></head><body><script src="/app.js"></script></body></html>'
      return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
    }
    if(u.pathname==='/app.js')return route.fulfill({contentType:'application/javascript',body:app.js})
    if(u.pathname==='/control-plane-proxy/health')return route.fulfill({json:{status:'ok'}})
    if(u.pathname==='/bookings/preview'&&route.request().method()==='POST'){previews++;return route.fulfill({json:preview})}
   }
   outside.push(u.origin+u.pathname)
   return route.abort()
  })
  const run={width,height,steps:[]}
  const inspect=async step=>{
   const snap=await page.evaluate(async()=>{
    await document.fonts.ready
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    const frame=document.querySelector('.ent-form-layout,.ent-review-layout')||document.querySelector('main')
    const col=getComputedStyle(frame)
    const head=document.querySelector('header > div')
    const aside=document.querySelector('.ent-sticky-aside')
    const ui=[...document.querySelectorAll('a,button,input,textarea,select,[role="alert"],#enterprise-booking-window-error,[data-testid="enterprise-booking-aside-time-error"],.ent-booking-radio-option')].filter(n=> n.offsetWidth>1&&n.offsetHeight>1&&getComputedStyle(n).opacity!=='0')
    const over=ui.flatMap(n=>{
      const b=n.getBoundingClientRect()
      return b.x<-.8||b.right>innerWidth+.8?[{target:n.getAttribute('href')?.split('?')[0],tag:n.tagName,id:n.id||n.dataset.testid||n.getAttribute('data-drt-intent')||n.className,x:Math.round(b.x),end:Math.round(b.right)}]:[]
    })
    const grids=[...document.querySelectorAll('main div')].filter(n=>getComputedStyle(n).display==='grid').slice(0,7).map(n=>({columns:getComputedStyle(n).gridTemplateColumns,width:n.offsetWidth,scroll:n.scrollWidth}))
    const errors=[...document.querySelectorAll('#enterprise-booking-window-error,[data-testid="enterprise-booking-aside-time-error"]')].map(n=>({id:n.id||n.dataset.testid,text:n.innerText,over:n.scrollWidth>n.clientWidth+1}))
    return {clientWidth:document.documentElement.clientWidth,bodyScroll:document.body.scrollWidth,documentScroll:document.documentElement.scrollWidth,height:innerHeight,
      head:{padding:getComputedStyle(head).padding,gap:getComputedStyle(head).gap,wrap:getComputedStyle(head).flexWrap,width:head.scrollWidth,height:head.offsetHeight},controls:ui.length,grids,over,errors,layout:{display:col.display,direction:col.flexDirection,tracks:col.gridTemplateColumns,width:frame.scrollWidth,aside:aside&&getComputedStyle(aside).position}}
   })
   run.steps.push({step,...snap})
   console.log(width,step,snap.documentScroll,snap.bodyScroll,snap.layout.width,snap.controls,JSON.stringify(snap.over.slice(0,4)))
  }
  const field=key=>page.locator('#enterprise-booking-'+key)
  const review=page.locator('a[data-drt-intent="enterprise-review"]')
  await page.goto(base+'/?empty=1')
  await page.locator('[data-testid="enterprise-home-upcoming-empty"]').waitFor()
  await inspect('home-empty')
  await page.goto(base+'/')
  await page.locator('[data-testid="enterprise-home-upcoming-mobile-trip-1"]').waitFor()
  await inspect('home-upcoming')
  const recordDirectory=async()=>{
   const f=await page.evaluate(()=>({path:location.pathname+location.search,
     mode:document.querySelector('input[name="passenger-mode"]:checked')?.value,
     terminalFilled:!!document.getElementById('enterprise-booking-terminal')?.value,
     flightFilled:!!document.getElementById('enterprise-booking-flight')?.value,
     airportDirection:document.querySelector('input[name="airport-direction"]:checked')?.value}))
   return f
  }
  run.quick=[]
  for(const state of ['empty','upcoming']){
   const openHome=async()=>{
    await page.goto(base+(state==='empty'?'/?empty=1':'/'))
    await page.locator(state==='empty'?'[data-testid="enterprise-home-upcoming-empty"]':'[data-testid="enterprise-home-upcoming-mobile-trip-1"]').waitFor()
   }
   await openHome()
   for(const [i,entry,mode,flight] of [[1,'self','self',false],[2,'delegate','other',false],[3,'airport','other',true]]){
    const link=page.locator('main a[href^="/bookings/new"]').nth(i)
    const info=await link.evaluate(el=>{
      const b=el.getBoundingClientRect()
      return {label:el.innerText,href:el.getAttribute('href'),x:Math.round(b.x),end:Math.round(b.right),overflow:getComputedStyle(document.body).overflowX,bodyLeft:document.body.scrollLeft}
    })
    const pos=await link.evaluate(el=>{
      const b=el.getBoundingClientRect()
      window.scrollBy(0,b.top-innerHeight/2)
      const p=el.getBoundingClientRect()
      return {centerHit:el.contains(document.elementFromPoint(p.x+p.width/2,p.y+p.height/2)),visiblePixels:Math.max(0,Math.round(Math.min(innerWidth,p.right)-Math.max(0,p.left)))}
    })
    // Assert before clicking: Playwright's click scrolls the body horizontally to reach off-screen links.
    assert.equal(pos.centerHit,true,`${width} ${state} ${entry}: finger must hit the link`)
    assert.ok(pos.visiblePixels>40,`${width} ${state} ${entry}: link must be within viewport`)
    assert.equal(info.bodyLeft,0)
    assert.equal(info.href,`/bookings/new?entry=${entry}`)
    await link.click({timeout:1800})
    await page.waitForURL('**/bookings/new**')
    await field('date').waitFor()
    const form=await recordDirectory()
    assert.equal(form.path,`/bookings/new?entry=${entry}`)
    assert.equal(form.mode,mode)
    assert.equal(form.flightFilled,flight)
    assert.equal(form.terminalFilled,flight)
    assert.equal(await page.evaluate(()=>document.body.scrollLeft),0)
    const result={state,entry,...info,...pos,form}
    console.log('quick',width,state,entry,info.x,pos.visiblePixels,form.mode,form.flightFilled)
    run.quick.push(result)
    await openHome()
   }
  }
  if(width===390){
    run.direct=[]
    for(const kind of ['self','delegate','airport']){
      await page.goto(base+'/bookings/new?entry='+kind)
      await field('date').waitFor()
      run.direct.push(await recordDirectory())
    }
    console.log('direct',JSON.stringify(run.direct))
    await page.goto(base+'/')
    await page.locator('[data-testid="enterprise-home-upcoming-mobile-trip-1"]').waitFor()
  }
  const active=page.locator('main a[href="/trip"]').first()
  await active.click()
  const tripDetail=page.getByTestId('enterprise-trip-detail-link')
  assert.equal(await tripDetail.getAttribute('href'),'/bookings/mobile-trip-1')
  await inspect('active-trip')
  await tripDetail.click()
  await page.waitForURL('**/bookings/mobile-trip-1')
  assert.equal(await page.getByTestId('enterprise-booking-detail-id').innerText(),upcoming.bookingId)
  run.tripDetail={path:new URL(page.url()).pathname,bookingId:upcoming.bookingId,entered:true}
  await page.goto(base+'/')
  await page.locator('main a[href="/bookings/new"]').first().click()
  await page.waitForURL('**/bookings/new')
  await field('date').waitFor()
  await inspect('new')
  const date=await field('date').inputValue()
  await page.locator('label[for="enterprise-booking-passenger-mode-other"]').click()
  const passenger='企業長姓名'+('甲乙丙丁'.repeat(7))+'ABCDE'
  const name=field('passenger')
  await name.click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(passenger)
  assert.equal(await name.inputValue(),passenger)
  await page.keyboard.press('Tab')
  run.tab=await page.evaluate(()=>document.activeElement.id)
  assert.equal(run.tab,'enterprise-booking-placard')
  await field('pickup').fill('新北市板橋區站前路測試上車地點')
  await field('dropoff').fill('臺北市中正區測試下車地點')
  await field('date').fill('2000-01-01')
  await field('window-error').waitFor()
  assert.equal(await review.getAttribute('aria-disabled'),'true')
  await inspect('invalid-date')
  if(width===390){
   await field('time').click()
   await page.setViewportSize({width,height:480})
   await inspect('reduced-viewport')
   await page.setViewportSize({width,height})
  }
  await field('date').fill(date)
  await field('window-error').waitFor({state:'hidden'})
  await field('time').fill('10:30')
  await field('contact').fill('0900000311')
  const seen=page.waitForResponse(res=>res.url()===base+'/bookings/preview'&&res.status()===200)
  await field('notes').fill('手機表單鍵盤操作')
  await seen
  assert.ok(previews>0)
  await page.waitForFunction(()=>document.querySelector('[data-drt-intent="enterprise-review"]').getAttribute('aria-disabled')==='false')
  await inspect('filled')
  await page.keyboard.press('Tab')
  run.ctaTab=await page.evaluate(()=>document.activeElement.dataset.drtIntent)
  assert.equal(run.ctaTab,'enterprise-review')
  await page.keyboard.press('Enter')
  await page.waitForURL('**/bookings/review?**')
  const button=page.locator('[data-testid="enterprise-booking-submit"][data-ready="true"]')
  await button.waitFor()
  assert.equal(await button.isEnabled(),true)
  assert.ok((await page.locator('main').innerText()).includes(passenger))
  assert.equal(await page.locator('main').getByText('新北市板橋區站前路測試上車地點',{exact:false}).count()>0,true)
  run.confirm={ready:true,longNameChars:passenger.length,nameOnReview:true,pickupOnReview:true,previews}
  await inspect('review')
  await button.click({trial:true})
  assert.equal(await button.evaluate(n=>{const b=n.getBoundingClientRect();return n.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))}),true)
  run.confirm.unobscured=true
  runs.push(run)
  await ctx.close()
 }
 }finally{
  await browser.close()
  closed=!browser.isConnected()
 }
 console.log('closed',closed,'errors',errors,'outside',outside)
 assert.deepEqual(errors,[])
 assert.deepEqual(outside,[])
 writeFileSync(resolve(evidenceDir,'browser-results.json'),JSON.stringify({sha:process.env.F05_SHA||'uncommitted',environment:'VM Chromium; original page, layout and form, synthetic session and directory; mocked API transport',chromium:browser.version(),closed,errors,outside,runs,cssHash:digest(app.css),bundleHash:digest(app.js)},null,2))
}
main().catch(e=>{console.error(e.stack?.slice(0,1160)||String(e));process.exitCode=1})
