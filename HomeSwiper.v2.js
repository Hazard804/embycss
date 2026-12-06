/* ============================================================================
 * HomeSwiper —— Emby 首页影院级轮播
 * ----------------------------------------------------------------------------
 * 版本：v2（当前推荐）。旧版原样存档于 HomeSwiper.v1.js，二者二选一。
 *
 * 性能 + 视觉 深度优化版
 *
 * 关键改动（相对旧版）：
 *   1. 图片尺寸校验改用 maxWidth = minWidth 的请求，语义等价但下载量降 60~80%
 *   2. 校验结果按 itemId+tag 持久化，二次加载零网络请求
 *   3. 校验改为“并发池 + 提前退出”，不再一次拉满 30 张原图
 *   4. 全部图片使用 srcset / sizes / picture，浏览器按视口取合适尺寸
 *   5. 移除外层嵌套 Swiper 与 1 张卡的假缩略图轨道，改为单层主轮播 + 真胶片轨道
 *   6. 删除 breakpoint 里 document 级别的 src 批量改写（原窗口 resize 会重下全站图）
 *   7. progress 回调 rAF 节流 + 元素引用缓存，transition 用 CSS 变量单点下发
 *   8. 事件全部委托，移除内联 onclick，文本统一转义
 *   9. 补齐 aria / 键盘 / prefers-reduced-motion / :focus-visible
 *  10. 加载遮罩加硬超时，加载失败不再永久黑屏
 *  11. 修正「进出其他页面再回首页，轮播不出来」：挂载判定改为
 *      「当前 home 视图里是否已有 root」，不再用 document.contains(root)
 *      ——旧首页只是被隐藏，它的 root 仍连着文档，会被误判成已挂载
 * ========================================================================== */

class CommonUtils {
	static loadExtastyle(content, id) {
		const existing = document.getElementById(id);
		if (existing) {
			existing.textContent = content;
			return existing;
		}
		const style = document.createElement('style');
		style.type = 'text/css';
		style.id = id;
		style.textContent = content;
		(document.head || document.documentElement).appendChild(style);
		return style;
	}

	static cleanCacheEveryDay() {
		const keyName = 'swiper_cache_last_clean_day';
		const d = new Date();
		const stamp = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
		try {
			if (localStorage.getItem(keyName) === stamp) return;
		} catch (e) { /* 隐私模式 */ }
		[localStorage, sessionStorage].forEach((store) => {
			try {
				Object.keys(store).forEach((k) => {
					if (k.indexOf('CACHE') === 0) store.removeItem(k);
				});
			} catch (e) { /* ignore */ }
		});
		try { localStorage.setItem(keyName, stamp); } catch (e) { /* ignore */ }
	}
}

class HomeSwiper {
	/* ═══════════════════════ 启动与配置 ═══════════════════════ */

	static start() {
		if (this.__booted) return;
		this.__booted = true;

		/* ---- 可调参数 ---- */
		/* 指定媒体库。留空 [] 表示所有启用的媒体库。
		   推荐写法：this.targetLibraryIds = ['媒体库Id', '媒体库Guid'];
		   也接受数组/字符串混写、逗号分隔，以及 parentId / parentLibraryId /
		   libraryIds 这几个别名变量（很多人在别处看到 parentId 就直接改名了，
		   变量名一换就没人读，筛选会静默退回全库 —— 这里一并收进来） */
		this.targetLibraryIds = [];
		// 轮播条目数（直接影响首屏流量，建议 12~20）
		this.showItemNum = 20;
		// 背景图视为“高清”的最小宽度
		this.minImageWidth = 1500;
		// 图片校验并发数（内网可调高，公网建议 4~6）
		this.validateConcurrency = 6;
		this.validateTimeout = 6000;
		this.fetchTimeout = 20000;
		// 自动播放间隔 / 切换时长（毫秒）
		this.autoplayDelay = 6000;
		this.slideSpeed = 700;
		/* ------------------ */

		this.itemQuery = {
			ImageTypes: 'Primary,Backdrop',
			EnableImageTypes: 'Primary,Backdrop,Banner,Logo',
			IncludeItemTypes: 'Movie,Series',
			SortBy: 'Random',
			Recursive: true,
			ImageTypeLimit: 1,
			Limit: 60,
			Fields: 'Taglines,Overview,ParentId,ProductionYear,OfficialRating,CommunityRating',
			EnableUserData: true,
			EnableTotalRecordCount: false
		};

		this.loadFlag = false;      // 是否已弹出加载遮罩
		this.mounted = false;       // 轮播是否已挂载
		this.flag_cssjs = true;     // 是否由 cssjs 插件加载（兼容首次不触发事件）
		this.hero = null;           // 主轮播实例
		this.rail = null;           // 胶片轨道实例
		this.root = null;           // 轮播根节点
		this.rootView = null;       // 该根节点所在的 home 视图（判断是否已挂载只认它）
		this.mounting = false;      // 是否正在挂载
		this._pendingMountView = null; // 挂载途中又进来的视图请求，本轮结束后补挂
		this.Alldata = [];          // 兼容旧结构：[{ data: items, Id: 0 }]
		this.itemMap = new Map();   // id -> item
		this.imgCache = {};         // id -> { t: tag, ok: 0|1 }

		/* 自动播放由一个自有时钟驱动，reasons 为空才走时间。
		   暂停原因：hover / focus / hidden / offscreen */
		this.ap = { reasons: new Set(), elapsed: 0, last: 0, raf: 0 };
		this.lastPtrAt = 0;         // 最近一次指针活动时刻（判断指针是否已离开）
		this.lastPtrEdge = false;   // 指针停止移动时是否贴着视口边缘（≈已移出窗口）
		this._hoverTick = null;     // 悬停租约的巡检定时器
		this.serverName = '';       // 服务器名，遮罩里先顶上，避免空一块等网络
		this.reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

		const uid = this.uid();
		// 缓存键带上筛选签名：改了 targetLibraryIds 之后普通的刷新页面（F5）
		// 也会自动作废旧缓存，不必再手动点「换一批」
		const scope = this.resolveLibraryIds().join(',') || 'all';
		this.cacheKey = 'CACHE|hs|items|' + uid + '|' + scope;
		this.imgCacheKey = 'CACHE|hs|imgv|' + uid;
		// 旧版缓存键没有筛选签名，留着也不会再被读到，顺手清掉
		try { localStorage.removeItem('CACHE|hs|items|' + uid); } catch (e) { /* ignore */ }

		this.user = this.readUser();
		this.imgCache = this.storeGet(this.imgCacheKey, {}) || {};

		/* 控制台核对用：HomeSwiperLibs() 打印当前用户可见的媒体库 Id / Guid，
		   直接抄进 targetLibraryIds 即可 */
		try {
			window.HomeSwiperLibs = () => ApiClient.getUserViews({}, ApiClient.getCurrentUserId())
				.then((res) => (res && res.Items) || [])
				.then((list) => {
					const rows = list.map((l) => ({ Name: l.Name, Id: l.Id, Guid: l.Guid || '' }));
					if (console.table) console.table(rows);
					else console.log(rows);
					return rows;
				});
		} catch (e) { /* ignore */ }

		this.SwiperCss = `
		/**
		 * Swiper 11.1.14
		 * Most modern mobile touch slider and framework with hardware accelerated transitions
		 * https://swiperjs.com
		 *
		 * Copyright 2014-2024 Vladimir Kharlampidi
		 *
		 * Released under the MIT License
		 *
		 * Released on: September 12, 2024
		 */
		:root{--swiper-theme-color:#007aff}:host{position:relative;display:block;margin-left:auto;margin-right:auto;z-index:1}.swiper{margin-left:auto;margin-right:auto;position:relative;overflow:hidden;list-style:none;padding:0;z-index:1;display:block}.swiper-vertical>.swiper-wrapper{flex-direction:column}.swiper-wrapper{position:relative;width:100%;height:100%;z-index:1;display:flex;transition-property:transform;transition-timing-function:var(--swiper-wrapper-transition-timing-function,initial);box-sizing:content-box}.swiper-android .swiper-slide,.swiper-ios .swiper-slide,.swiper-wrapper{transform:translate3d(0px,0,0)}.swiper-horizontal{touch-action:pan-y}.swiper-vertical{touch-action:pan-x}.swiper-slide{flex-shrink:0;width:100%;height:100%;position:relative;transition-property:transform;display:block}.swiper-slide-invisible-blank{visibility:hidden}.swiper-autoheight,.swiper-autoheight .swiper-slide{height:auto}.swiper-autoheight .swiper-wrapper{align-items:flex-start;transition-property:transform,height}.swiper-backface-hidden .swiper-slide{transform:translateZ(0);-webkit-backface-visibility:hidden;backface-visibility:hidden}.swiper-3d.swiper-css-mode .swiper-wrapper{perspective:1200px}.swiper-3d .swiper-wrapper{transform-style:preserve-3d}.swiper-3d{perspective:1200px}.swiper-3d .swiper-cube-shadow,.swiper-3d .swiper-slide{transform-style:preserve-3d}.swiper-css-mode>.swiper-wrapper{overflow:auto;scrollbar-width:none;-ms-overflow-style:none}.swiper-css-mode>.swiper-wrapper::-webkit-scrollbar{display:none}.swiper-css-mode>.swiper-wrapper>.swiper-slide{scroll-snap-align:start start}.swiper-css-mode.swiper-horizontal>.swiper-wrapper{scroll-snap-type:x mandatory}.swiper-css-mode.swiper-vertical>.swiper-wrapper{scroll-snap-type:y mandatory}.swiper-css-mode.swiper-free-mode>.swiper-wrapper{scroll-snap-type:none}.swiper-css-mode.swiper-free-mode>.swiper-wrapper>.swiper-slide{scroll-snap-align:none}.swiper-css-mode.swiper-centered>.swiper-wrapper::before{content:'';flex-shrink:0;order:9999}.swiper-css-mode.swiper-centered>.swiper-wrapper>.swiper-slide{scroll-snap-align:center center;scroll-snap-stop:always}.swiper-css-mode.swiper-centered.swiper-horizontal>.swiper-wrapper>.swiper-slide:first-child{margin-inline-start:var(--swiper-centered-offset-before)}.swiper-css-mode.swiper-centered.swiper-horizontal>.swiper-wrapper::before{height:100%;min-height:1px;width:var(--swiper-centered-offset-after)}.swiper-css-mode.swiper-centered.swiper-vertical>.swiper-wrapper>.swiper-slide:first-child{margin-block-start:var(--swiper-centered-offset-before)}.swiper-css-mode.swiper-centered.swiper-vertical>.swiper-wrapper::before{width:100%;min-width:1px;height:var(--swiper-centered-offset-after)}.swiper-3d .swiper-slide-shadow,.swiper-3d .swiper-slide-shadow-bottom,.swiper-3d .swiper-slide-shadow-left,.swiper-3d .swiper-slide-shadow-right,.swiper-3d .swiper-slide-shadow-top{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:10}.swiper-3d .swiper-slide-shadow{background:rgba(0,0,0,.15)}.swiper-3d .swiper-slide-shadow-left{background-image:linear-gradient(to left,rgba(0,0,0,.5),rgba(0,0,0,0))}.swiper-3d .swiper-slide-shadow-right{background-image:linear-gradient(to right,rgba(0,0,0,.5),rgba(0,0,0,0))}.swiper-3d .swiper-slide-shadow-top{background-image:linear-gradient(to top,rgba(0,0,0,.5),rgba(0,0,0,0))}.swiper-3d .swiper-slide-shadow-bottom{background-image:linear-gradient(to bottom,rgba(0,0,0,.5),rgba(0,0,0,0))}.swiper-lazy-preloader{width:42px;height:42px;position:absolute;left:50%;top:50%;margin-left:-21px;margin-top:-21px;z-index:10;transform-origin:50%;box-sizing:border-box;border:4px solid var(--swiper-preloader-color,var(--swiper-theme-color));border-radius:50%;border-top-color:transparent}.swiper-watch-progress .swiper-slide-visible .swiper-lazy-preloader,.swiper:not(.swiper-watch-progress) .swiper-lazy-preloader{animation:swiper-preloader-spin 1s infinite linear}.swiper-lazy-preloader-white{--swiper-preloader-color:#fff}.swiper-lazy-preloader-black{--swiper-preloader-color:#000}@keyframes swiper-preloader-spin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}.swiper-virtual .swiper-slide{-webkit-backface-visibility:hidden;transform:translateZ(0)}.swiper-virtual.swiper-css-mode .swiper-wrapper::after{content:'';position:absolute;left:0;top:0;pointer-events:none}.swiper-virtual.swiper-css-mode.swiper-horizontal .swiper-wrapper::after{height:1px;width:var(--swiper-virtual-size)}.swiper-virtual.swiper-css-mode.swiper-vertical .swiper-wrapper::after{width:1px;height:var(--swiper-virtual-size)}:root{--swiper-navigation-size:44px}.swiper-button-next,.swiper-button-prev{position:absolute;top:var(--swiper-navigation-top-offset,50%);width:calc(var(--swiper-navigation-size)/ 44 * 27);height:var(--swiper-navigation-size);margin-top:calc(0px - (var(--swiper-navigation-size)/ 2));z-index:10;cursor:pointer;display:flex;align-items:center;justify-content:center;color:var(--swiper-navigation-color,var(--swiper-theme-color))}.swiper-button-next.swiper-button-disabled,.swiper-button-prev.swiper-button-disabled{opacity:.35;cursor:auto;pointer-events:none}.swiper-button-next.swiper-button-hidden,.swiper-button-prev.swiper-button-hidden{opacity:0;cursor:auto;pointer-events:none}.swiper-navigation-disabled .swiper-button-next,.swiper-navigation-disabled .swiper-button-prev{display:none!important}.swiper-button-next svg,.swiper-button-prev svg{width:100%;height:100%;object-fit:contain;transform-origin:center}.swiper-rtl .swiper-button-next svg,.swiper-rtl .swiper-button-prev svg{transform:rotate(180deg)}.swiper-button-prev,.swiper-rtl .swiper-button-next{left:var(--swiper-navigation-sides-offset,10px);right:auto}.swiper-button-next,.swiper-rtl .swiper-button-prev{right:var(--swiper-navigation-sides-offset,10px);left:auto}.swiper-button-lock{display:none}.swiper-button-next:after,.swiper-button-prev:after{font-family:swiper-icons;font-size:var(--swiper-navigation-size);text-transform:none!important;letter-spacing:0;font-variant:initial;line-height:1}.swiper-button-prev:after,.swiper-rtl .swiper-button-next:after{content:'prev'}.swiper-button-next,.swiper-rtl .swiper-button-prev{right:var(--swiper-navigation-sides-offset,10px);left:auto}.swiper-button-next:after,.swiper-rtl .swiper-button-prev:after{content:'next'}.swiper-pagination{position:absolute;text-align:center;transition:.3s opacity;transform:translate3d(0,0,0);z-index:10}.swiper-pagination.swiper-pagination-hidden{opacity:0}.swiper-pagination-disabled>.swiper-pagination,.swiper-pagination.swiper-pagination-disabled{display:none!important}.swiper-horizontal>.swiper-pagination-bullets,.swiper-pagination-bullets.swiper-pagination-horizontal,.swiper-pagination-custom,.swiper-pagination-fraction{bottom:var(--swiper-pagination-bottom,8px);top:var(--swiper-pagination-top,auto);left:0;width:100%}.swiper-pagination-bullets-dynamic{overflow:hidden;font-size:0}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet{transform:scale(.33);position:relative}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet-active{transform:scale(1)}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet-active-main{transform:scale(1)}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet-active-prev{transform:scale(.66)}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet-active-prev-prev{transform:scale(.33)}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet-active-next{transform:scale(.66)}.swiper-pagination-bullets-dynamic .swiper-pagination-bullet-active-next-next{transform:scale(.33)}.swiper-pagination-bullet{width:var(--swiper-pagination-bullet-width,var(--swiper-pagination-bullet-size,8px));height:var(--swiper-pagination-bullet-height,var(--swiper-pagination-bullet-size,8px));display:inline-block;border-radius:var(--swiper-pagination-bullet-border-radius,50%);background:var(--swiper-pagination-bullet-inactive-color,#000);opacity:var(--swiper-pagination-bullet-inactive-opacity, .2)}button.swiper-pagination-bullet{border:none;margin:0;padding:0;box-shadow:none;-webkit-appearance:none;appearance:none}.swiper-pagination-clickable .swiper-pagination-bullet{cursor:pointer}.swiper-pagination-bullet:only-child{display:none!important}.swiper-pagination-bullet-active{opacity:var(--swiper-pagination-bullet-opacity, 1);background:var(--swiper-pagination-color,var(--swiper-theme-color))}.swiper-pagination-vertical.swiper-pagination-bullets,.swiper-vertical>.swiper-pagination-bullets{right:var(--swiper-pagination-right,8px);left:var(--swiper-pagination-left,auto);top:50%;transform:translate3d(0px,-50%,0)}.swiper-pagination-vertical.swiper-pagination-bullets .swiper-pagination-bullet,.swiper-vertical>.swiper-pagination-bullets .swiper-pagination-bullet{margin:var(--swiper-pagination-bullet-vertical-gap,6px) 0;display:block}.swiper-pagination-vertical.swiper-pagination-bullets.swiper-pagination-bullets-dynamic,.swiper-vertical>.swiper-pagination-bullets.swiper-pagination-bullets-dynamic{top:50%;transform:translateY(-50%);width:8px}.swiper-pagination-vertical.swiper-pagination-bullets.swiper-pagination-bullets-dynamic .swiper-pagination-bullet,.swiper-vertical>.swiper-pagination-bullets.swiper-pagination-bullets-dynamic .swiper-pagination-bullet{display:inline-block;transition:.2s transform,.2s top}.swiper-horizontal>.swiper-pagination-bullets .swiper-pagination-bullet,.swiper-pagination-horizontal.swiper-pagination-bullets .swiper-pagination-bullet{margin:0 var(--swiper-pagination-bullet-horizontal-gap,4px)}.swiper-horizontal>.swiper-pagination-bullets.swiper-pagination-bullets-dynamic,.swiper-pagination-horizontal.swiper-pagination-bullets.swiper-pagination-bullets-dynamic{left:50%;transform:translateX(-50%);white-space:nowrap}.swiper-horizontal>.swiper-pagination-bullets.swiper-pagination-bullets-dynamic .swiper-pagination-bullet,.swiper-pagination-horizontal.swiper-pagination-bullets.swiper-pagination-bullets-dynamic .swiper-pagination-bullet{transition:.2s transform,.2s left}.swiper-horizontal.swiper-rtl>.swiper-pagination-bullets-dynamic .swiper-pagination-bullet{transition:.2s transform,.2s right}.swiper-pagination-fraction{color:var(--swiper-pagination-fraction-color,inherit)}.swiper-pagination-progressbar{background:var(--swiper-pagination-progressbar-bg-color,rgba(0,0,0,.25));position:absolute}.swiper-pagination-progressbar .swiper-pagination-progressbar-fill{background:var(--swiper-pagination-color,var(--swiper-theme-color));position:absolute;left:0;top:0;width:100%;height:100%;transform:scale(0);transform-origin:left top}.swiper-rtl .swiper-pagination-progressbar .swiper-pagination-progressbar-fill{transform-origin:right top}.swiper-horizontal>.swiper-pagination-progressbar,.swiper-pagination-progressbar.swiper-pagination-horizontal,.swiper-pagination-progressbar.swiper-pagination-vertical.swiper-pagination-progressbar-opposite,.swiper-vertical>.swiper-pagination-progressbar.swiper-pagination-progressbar-opposite{width:100%;height:var(--swiper-pagination-progressbar-size,4px);left:0;top:0}.swiper-horizontal>.swiper-pagination-progressbar.swiper-pagination-progressbar-opposite,.swiper-pagination-progressbar.swiper-pagination-horizontal.swiper-pagination-progressbar-opposite,.swiper-pagination-progressbar.swiper-pagination-vertical,.swiper-vertical>.swiper-pagination-progressbar{width:var(--swiper-pagination-progressbar-size,4px);height:100%;left:0;top:0}.swiper-pagination-lock{display:none}.swiper-scrollbar{border-radius:var(--swiper-scrollbar-border-radius,10px);position:relative;touch-action:none;background:var(--swiper-scrollbar-bg-color,rgba(0,0,0,.1))}.swiper-scrollbar-disabled>.swiper-scrollbar,.swiper-scrollbar.swiper-scrollbar-disabled{display:none!important}.swiper-horizontal>.swiper-scrollbar,.swiper-scrollbar.swiper-scrollbar-horizontal{position:absolute;left:var(--swiper-scrollbar-sides-offset,1%);bottom:var(--swiper-scrollbar-bottom,4px);top:var(--swiper-scrollbar-top,auto);z-index:50;height:var(--swiper-scrollbar-size,4px);width:calc(100% - 2 * var(--swiper-scrollbar-sides-offset,1%))}.swiper-scrollbar.swiper-scrollbar-vertical,.swiper-vertical>.swiper-scrollbar{position:absolute;left:var(--swiper-scrollbar-left,auto);right:var(--swiper-scrollbar-right,4px);top:var(--swiper-scrollbar-sides-offset,1%);z-index:50;width:var(--swiper-scrollbar-size,4px);height:calc(100% - 2 * var(--swiper-scrollbar-sides-offset,1%))}.swiper-scrollbar-drag{height:100%;width:100%;position:relative;background:var(--swiper-scrollbar-drag-bg-color,rgba(0,0,0,.5));border-radius:var(--swiper-scrollbar-border-radius,10px);left:0;top:0}.swiper-scrollbar-cursor-drag{cursor:move}.swiper-scrollbar-lock{display:none}.swiper-zoom-container{width:100%;height:100%;display:flex;justify-content:center;align-items:center;text-align:center}.swiper-zoom-container>canvas,.swiper-zoom-container>img,.swiper-zoom-container>svg{max-width:100%;max-height:100%;object-fit:contain}.swiper-slide-zoomed{cursor:move;touch-action:none}.swiper .swiper-notification{position:absolute;left:0;top:0;pointer-events:none;opacity:0;z-index:-1000}.swiper-free-mode>.swiper-wrapper{transition-timing-function:ease-out;margin:0 auto}.swiper-grid>.swiper-wrapper{flex-wrap:wrap}.swiper-grid-column>.swiper-wrapper{flex-wrap:wrap;flex-direction:column}.swiper-fade.swiper-free-mode .swiper-slide{transition-timing-function:ease-out}.swiper-fade .swiper-slide{pointer-events:none;transition-property:opacity}.swiper-fade .swiper-slide .swiper-slide{pointer-events:none}.swiper-fade .swiper-slide-active{pointer-events:auto}.swiper-fade .swiper-slide-active .swiper-slide-active{pointer-events:auto}.swiper.swiper-cube{overflow:visible}.swiper-cube .swiper-slide{pointer-events:none;-webkit-backface-visibility:hidden;backface-visibility:hidden;z-index:1;visibility:hidden;transform-origin:0 0;width:100%;height:100%}.swiper-cube .swiper-slide .swiper-slide{pointer-events:none}.swiper-cube.swiper-rtl .swiper-slide{transform-origin:100% 0}.swiper-cube .swiper-slide-active,.swiper-cube .swiper-slide-active .swiper-slide-active{pointer-events:auto}.swiper-cube .swiper-slide-active,.swiper-cube .swiper-slide-next,.swiper-cube .swiper-slide-prev{pointer-events:auto;visibility:visible}.swiper-cube .swiper-cube-shadow{position:absolute;left:0;bottom:0px;width:100%;height:100%;opacity:.6;z-index:0}.swiper-cube .swiper-cube-shadow:before{content:'';background:#000;position:absolute;left:0;top:0;bottom:0;right:0;filter:blur(50px)}.swiper-cube .swiper-slide-next+.swiper-slide{pointer-events:auto;visibility:visible}.swiper-cube .swiper-slide-shadow-cube.swiper-slide-shadow-bottom,.swiper-cube .swiper-slide-shadow-cube.swiper-slide-shadow-left,.swiper-cube .swiper-slide-shadow-cube.swiper-slide-shadow-right,.swiper-cube .swiper-slide-shadow-cube.swiper-slide-shadow-top{z-index:0;-webkit-backface-visibility:hidden;backface-visibility:hidden}.swiper.swiper-flip{overflow:visible}.swiper-flip .swiper-slide{pointer-events:none;-webkit-backface-visibility:hidden;backface-visibility:hidden;z-index:1}.swiper-flip .swiper-slide .swiper-slide{pointer-events:none}.swiper-flip .swiper-slide-active,.swiper-flip .swiper-slide-active .swiper-slide-active{pointer-events:auto}.swiper-flip .swiper-slide-shadow-flip.swiper-slide-shadow-bottom,.swiper-flip .swiper-slide-shadow-flip.swiper-slide-shadow-left,.swiper-flip .swiper-slide-shadow-flip.swiper-slide-shadow-right,.swiper-flip .swiper-slide-shadow-flip.swiper-slide-shadow-top{z-index:0;-webkit-backface-visibility:hidden;backface-visibility:hidden}.swiper-creative .swiper-slide{-webkit-backface-visibility:hidden;backface-visibility:hidden;overflow:hidden;transition-property:transform,opacity,height}.swiper.swiper-cards{overflow:visible}.swiper-cards .swiper-slide{transform-origin:center bottom;-webkit-backface-visibility:hidden;backface-visibility:hidden;overflow:hidden}
		`;

		this.customCss = `
		/* ══════════════════════════════════════════════════════════════════
		   HomeSwiper · 样式表
		   ------------------------------------------------------------------
		   设计语言：影院海报感
		     · 宋体大标题（高对比衬线）作为记忆点，替代通用无衬线
		     · 暖橘单一强调色，只出现在 Play 按钮 / 进度 / 激活指示
		     · 三层纵深：背景渐变 → 图片 Ken Burns → 左侧阅读蒙版
		     · 动效只动 transform / opacity，全部可被 reduced-motion 关闭
		   ══════════════════════════════════════════════════════════════════ */

		/* ── 1. 设计令牌 ───────────────────────────────────────────────── */
		.section00 {
			--hs-accent: #ff6a3d;
			/* 胶片轨道的几何参数集中在这里：页码指示器要按它定位 */
			--hs-rail-h: 84px;
			--hs-rail-b: clamp(26px, 4.6vh, 54px);
			--hs-accent-dim: rgba(255, 106, 61, .18);
			--hs-ink: #ffffff;
			--hs-ink-2: rgba(255, 255, 255, .76);
			--hs-ink-3: rgba(255, 255, 255, .46);
			--hs-line: rgba(255, 255, 255, .14);
			--hs-glass: rgba(12, 13, 17, .42);
			--hs-glass-hi: rgba(255, 255, 255, .12);
			--hs-ease: cubic-bezier(.22, 1, .36, 1);
			--hs-ease-out: cubic-bezier(.16, 1, .3, 1);
			--hs-ease-back: cubic-bezier(.34, 1.56, .64, 1);
			/* 换页专用的减速曲线：+ 号之前的 .61 会让动画中段就"收力"，
			   改成 1 之后减速拖得更长，滑过去再稳稳停住，手感更高级 */
			--hs-ease-slide: cubic-bezier(.3, 1, .32, 1);
			--hs-serif: "Source Han Serif SC", "Noto Serif SC", "Noto Serif CJK SC", "Source Han Serif CN", "Songti SC", "STSong", "SimSun", serif;
			--hs-sans: "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif;
		}

		/* ── 2. 舞台 ───────────────────────────────────────────────────── */
		.section00 {
			position: relative;
			width: 100%;
			/* 必须能被父级的 flex 布局压扁：显式禁止收缩，
			   否则 .sections 若为 flex 容器，这里会被挤到 min-height 上 */
			flex: 0 0 auto;
			align-self: stretch;
			/* 占满首屏：dvh 让移动端地址栏收放时不会露出下一行 */
			height: 100vh !important;
			height: 100dvh !important;
			min-height: 320px;
			max-height: none;
			margin: 0;
			padding: 0;
			overflow: hidden;
			background: #05060a;
			isolation: isolate;
			-webkit-mask-image: linear-gradient(to top, transparent 0%, #000 6px);
			mask-image: linear-gradient(to top, transparent 0%, #000 6px);
			/* 首次挂载时淡入：避免「内容突然砸到屏幕上」 */
			animation: hs-enter .7s var(--hs-ease-out) both;
		}

		@keyframes hs-enter {
			from { opacity: 0; }
			to   { opacity: 1; }
		}

		/* 氛围层直接画在每一页的蒙版上（见 .hs-scrim），
		   不再用根节点的全屏遮罩——那会把箭头和进度线一起压暗 */

		.hs-stage {
			position: absolute;
			inset: 0;
			/* 页面底色放在这里：slide 自身透明，图片层才能落到固定蒙版之下 */
			background: #0a0b10;
		}

		/* ── 3. 主轮播与媒体层 ─────────────────────────────────────────── */
		.hs-hero {
			position: absolute !important;
			inset: 0;
			width: 100%;
			height: 100%;
			z-index: 1;
		}

		.hs-hero .swiper-wrapper {
			transition-timing-function: var(--hs-ease-slide);
		}

		.hs-slide {
			position: relative;
			overflow: hidden;
			background: #0a0b10;
			/* 不要再加 contain: paint —— 循环模式下 Swiper 会搬动节点，
			   多余的 containment 会让个别页偶发不重绘 */
		}

		/* Ken Burns 层：唯一的动效层，不含任何 JS 位移 */
		.hs-zoom {
			position: absolute;
			inset: 0;
			/* 缩放原点下移：放大时向下方生长，顶部画面保持不动 */
			transform-origin: 50% 25%;
		}

		.hs-zoom picture {
			display: contents;
		}

		/* 低清占位：64px 的原图拉满整屏，30 倍放大后天然是一层柔和色块。
		   放在 .hs-zoom 内部（它自己就是层叠上下文），z-index:-1 正好压在
		   主图之下、背景之上；放外面会落到 stage 背景之后，等于看不见。 */
		.hs-lqip {
			position: absolute;
			inset: 0;
			z-index: -1;
			background-size: cover;
			background-position: center 25%;
			pointer-events: none;
			transition: opacity .55s var(--hs-ease);
		}

		.hs-lqip.is-done {
			opacity: 0;
		}

		.hs-cover {
			display: block;
			width: 100%;
			height: 100%;
			object-fit: cover;
			/* 16:9 素材放进满屏容器必然上下裁切；底部本来就被渐变压住，
			   把裁切重心上移，画面主体才不会被切掉 */
			object-position: center 25%;
			user-select: none;
			-webkit-user-drag: none;
		}

		/* 入场收束：新页滑进来的瞬间略大，0.9s 内收回原尺寸。
		   与父级的 Ken Burns 叠加，得到“镜头对焦”的质感，
		   但起点只有 3.5%，不会像之前那样一进来就裁掉一圈 */
		.swiper-slide-active .hs-cover {
			animation: hs-settle .95s var(--hs-ease-out) both;
		}

		@keyframes hs-settle {
			from { transform: scale(1.035); }
			to   { transform: scale(1); }
		}

		.swiper-slide-active .hs-zoom {
			/* 线性 18s、幅度 4.5%：开头几乎看不出来，全程缓缓推进 */
			animation: hs-kenburns 18s linear both;
		}

		/* 奇偶页交替推进焦点，避免每张都用同一个运镜方向而显得机械 */
		.hs-slide:nth-child(odd) .hs-zoom {
			transform-origin: 38% 22%;
		}

		.hs-slide:nth-child(even) .hs-zoom {
			transform-origin: 62% 28%;
		}

		@keyframes hs-kenburns {
			from { transform: scale(1); }
			to   { transform: scale(1.045); }
		}

		/* 阅读蒙版：左下暗角为主，左缘只留很轻的基础压暗。
		   原先是一条 96° 的横向黑渐变，页的左缘等于纯黑——
		   切换时这条黑边会被拖过画面中央，看起来像一条黑带扫过。
		   改成径向暗角后没有硬边，滑动过程中几乎察觉不到。 */
		.hs-scrim {
			position: absolute;
			inset: 0;
			z-index: 2;
			pointer-events: none;
			background:
				/* 左下主体暗角：文字永远压在暗部 */
				radial-gradient(135% 130% at 0% 100%,
					rgba(4, 5, 8, .96) 0%,
					rgba(4, 5, 8, .82) 26%,
					rgba(4, 5, 8, .44) 48%,
					rgba(4, 5, 8, .12) 67%,
					transparent 80%),
				/* 左缘基础压暗：只到 .42，滑过时不会形成黑带 */
				linear-gradient(96deg, rgba(4, 5, 8, .42) 0%, rgba(4, 5, 8, .18) 32%, transparent 56%),
				/* 顶部轻压：明亮素材下给 Emby 导航栏留出可读的底 */
				linear-gradient(to bottom, rgba(0, 0, 0, .34) 0%, rgba(0, 0, 0, .10) 13%, transparent 30%),
				/* 底部压暗：给进度线、按钮、胶片轨道垫底 */
				linear-gradient(to top, rgba(0, 0, 0, .78) 0%, rgba(0, 0, 0, .28) 28%, transparent 56%),
				/* 一点点暖色氛围，避免整屏纯黑 */
				radial-gradient(110% 70% at 8% 104%, rgba(255, 106, 61, .10), transparent 58%);
		}

		/* ── 3.5 氛围层：光标光晕 + 胶片颗粒 ──────────────────────────── */

		/* 跟随指针的暖光。用 transform 位移 + lerp 缓动，全程只走合成层；
		   压在文字上只是提亮，不影响可读性。
		   注意：screen 混合在亮画面上几乎没有可见增益（实测亮底 +2~4 级、
		   暗底 +17 级），所以内圈给了 .18 才稳得住；这仍是纯合成操作，
		   不产生额外绘制，想更淡只调这两个 alpha 即可。 */
		.hs-glow {
			position: absolute;
			top: 0;
			left: 0;
			z-index: 2;
			width: min(62vw, 720px);
			height: min(62vw, 720px);
			border-radius: 50%;
			background: radial-gradient(circle,
				rgba(255, 196, 158, .18) 0%,
				rgba(255, 140, 94, .085) 40%,
				rgba(255, 108, 62, .03) 58%,
				transparent 74%);
			mix-blend-mode: screen;
			opacity: 0;
			pointer-events: none;
			will-change: transform;
			transition: opacity .7s var(--hs-ease);
		}

		.hs-glow.is-on {
			opacity: 1;
		}

		/* 颗粒：一张 140px 的噪声图平铺，给数字画面加胶片质地。
		   静态层，绘制一次，之后只是合成 */
		.hs-grain {
			position: absolute;
			inset: 0;
			z-index: 5;
			pointer-events: none;
			opacity: .038;
			background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)'/%3E%3C/svg%3E");
			background-repeat: repeat;
		}

		/* ── 3.6 页码指示 ─────────────────────────────────────────────── */
		.hs-index {
			position: absolute;
			right: clamp(16px, 3.2vw, 64px);
			bottom: calc(var(--hs-rail-b) + var(--hs-rail-h) + 14px);
			z-index: 7;
			display: flex;
			align-items: baseline;
			gap: .44em;
			font-family: var(--hs-sans);
			font-size: 12px;
			line-height: 1;
			letter-spacing: .16em;
			color: rgba(255, 255, 255, .72);
			font-variant-numeric: tabular-nums;
			/* 页码可能落在天空等亮部，加一层柔影保证可读 */
			text-shadow: 0 1px 10px rgba(0, 0, 0, .85), 0 0 3px rgba(0, 0, 0, .65);
			pointer-events: none;
		}

		.hs-index b {
			display: inline-block;
			min-width: 2.1em;
			font-size: 15px;
			font-weight: 700;
			letter-spacing: .1em;
			color: var(--hs-ink);
			text-align: right;
		}

		.hs-index .hs-index-sep {
			opacity: .45;
		}

		.hs-index::before {
			content: "";
			width: 26px;
			height: 1px;
			margin-right: .2em;
			background: currentColor;
			opacity: .4;
			transform: translateY(-.32em);
		}

		/* ── 4. 文案 ───────────────────────────────────────────────────── */
		.hs-copy {
			position: absolute;
			left: 0;
			bottom: 0;
			z-index: 3;
			display: flex;
			flex-direction: column;
			align-items: flex-start;
			justify-content: flex-end;
			gap: clamp(6px, .9vh, 12px);
			max-width: min(620px, 48%);
			max-height: 100%;
			padding: 0 clamp(20px, 4.6vw, 76px) clamp(36px, 7vh, 96px);
		}

		/* 空间不足时优先压缩简介，标题和按钮永远不能被裁掉 */
		.hs-copy > * {
			flex: 0 0 auto;
			min-height: 0;
		}

		.hs-copy > .hs-overview {
			flex: 0 1 auto;
		}

		/* 逐项入场：总时长控制在 0.9s 内（旧版最长 2.6s，观感迟滞） */
		.hs-copy > * {
			opacity: 0;
			transform: translate3d(0, 26px, 0);
			transition: opacity .8s var(--hs-ease-out), transform .8s var(--hs-ease-out);
		}

		.hs-slide.hs-current .hs-copy > * {
			opacity: 1;
			transform: none;
		}

		.hs-slide.hs-current .hs-copy > *:nth-child(1) { transition-delay: .06s; }
		.hs-slide.hs-current .hs-copy > *:nth-child(2) { transition-delay: .14s; }
		.hs-slide.hs-current .hs-copy > *:nth-child(3) { transition-delay: .22s; }
		.hs-slide.hs-current .hs-copy > *:nth-child(4) { transition-delay: .30s; }
		.hs-slide.hs-current .hs-copy > *:nth-child(5) { transition-delay: .38s; }

		.hs-eyebrow {
			display: flex;
			align-items: center;
			gap: .62em;
			font-family: var(--hs-sans);
			font-size: clamp(11px, 1.05vw, 13px);
			letter-spacing: .14em;
			text-transform: uppercase;
			color: var(--hs-ink-2);
			font-variant-numeric: tabular-nums;
		}

		.hs-badge {
			padding: .34em .72em;
			border-radius: 5px;
			background: var(--hs-accent-dim);
			border: 1px solid rgba(255, 106, 61, .30);
			color: #ffb59a;
			letter-spacing: .1em;
		}

		.hs-dot {
			width: 3px;
			height: 3px;
			border-radius: 50%;
			background: currentColor;
			opacity: .42;
		}

		.hs-score {
			color: #ffd166;
			font-weight: 700;
		}

		.hs-title {
			margin: 0;
			font-family: var(--hs-serif);
			font-weight: 700;
			font-size: clamp(28px, 4.6vw, 96px);
			line-height: 1.08;
			letter-spacing: .004em;
			/* 中文标题里的标点不再占满一格，排面更紧致（不支持的浏览器忽略） */
			text-spacing-trim: space-first;
			color: var(--hs-ink);
			text-shadow: 0 4px 36px rgba(0, 0, 0, .62);
			display: -webkit-box;
			-webkit-line-clamp: 2;
			-webkit-box-orient: vertical;
			overflow: hidden;
		}

		.hs-tagline {
			margin: 0;
			font-family: var(--hs-sans);
			font-size: clamp(13px, 1.24vw, 17px);
			letter-spacing: .05em;
			color: var(--hs-ink-2);
		}

		.hs-overview {
			margin: 0;
			max-width: 44ch;
			font-family: var(--hs-sans);
			font-size: clamp(13px, 1.15vw, 16px);
			line-height: 1.64;
			color: var(--hs-ink-2);
			display: -webkit-box;
			-webkit-line-clamp: 3;
			-webkit-box-orient: vertical;
			overflow: hidden;
		}

		/* ── 5. 按钮 ───────────────────────────────────────────────────── */
		.hs-actions {
			display: flex;
			gap: 12px;
			margin-top: clamp(4px, 1.2vh, 16px);
		}

		.hs-btn {
			position: relative;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			gap: .5em;
			min-height: 46px;
			min-width: 118px;
			padding: 0 1.45em;
			border: 0;
			border-radius: 999px;
			font-family: var(--hs-sans);
			font-size: clamp(13px, 1.05vw, 15px);
			font-weight: 700;
			letter-spacing: .09em;
			cursor: pointer;
			overflow: hidden;
			-webkit-tap-highlight-color: transparent;
			transition: transform .38s var(--hs-ease-back), box-shadow .35s var(--hs-ease), background-color .28s var(--hs-ease);
		}

		.hs-btn svg {
			width: 1.05em;
			height: 1.05em;
			flex: none;
		}

		.hs-btn-primary {
			background: var(--hs-accent);
			color: #1a0c06;
			box-shadow: 0 12px 28px -14px rgba(255, 106, 61, .95);
		}

		/* 悬停时一道柔光扫过：唯一的“装饰性”动效，很轻，不抢内容 */
		.hs-btn-primary::after {
			content: "";
			position: absolute;
			top: -50%;
			left: 0;
			width: 42%;
			height: 200%;
			pointer-events: none;
			background: linear-gradient(100deg, transparent, rgba(255, 255, 255, .62) 50%, transparent);
			transform: translateX(-220%) skewX(-14deg);
			transition: transform .8s var(--hs-ease-out);
		}

		.hs-btn-primary:hover::after,
		.hs-btn-primary:focus-visible::after {
			transform: translateX(360%) skewX(-14deg);
		}

		.hs-btn-primary:hover {
			background: #ff7d54;
			transform: translateY(-2px);
			box-shadow: 0 18px 34px -16px rgba(255, 106, 61, 1);
		}

		.hs-btn-ghost {
			background: var(--hs-glass-hi);
			color: var(--hs-ink);
			border: 1px solid var(--hs-line);
			-webkit-backdrop-filter: blur(12px);
			backdrop-filter: blur(12px);
		}

		.hs-btn-ghost:hover {
			background: rgba(255, 255, 255, .20);
			transform: translateY(-2px);
		}

		.hs-btn:active {
			transform: translateY(1px) scale(.97);
			transition-duration: .09s;
		}

		/* 焦点态：键盘可达才显示，鼠标点击不出现 */
		.hs-btn:focus-visible,
		.hs-nav:focus-visible,
		.hs-refresh:focus-visible,
		.hs-card:focus-visible {
			outline: 2px solid var(--hs-accent);
			outline-offset: 3px;
		}

		/* ── 6. 左右箭头 ────────────────────────────────────────────────── */
		.hs-nav {
			position: absolute;
			top: 50%;
			z-index: 6;
			width: 50px;
			height: 50px;
			margin-top: -25px;
			padding: 0;
			display: flex;
			align-items: center;
			justify-content: center;
			border-radius: 50%;
			color: #fff;
			background: var(--hs-glass);
			border: 1px solid var(--hs-line);
			-webkit-backdrop-filter: blur(14px) saturate(140%);
			backdrop-filter: blur(14px) saturate(140%);
			cursor: pointer;
			opacity: 0;
			transform: translateY(8px);
			transition: opacity .35s var(--hs-ease), transform .5s var(--hs-ease-back), background-color .28s;
		}

		.hs-nav svg {
			width: 20px;
			height: 20px;
		}

		.hs-hero:hover .hs-nav,
		.hs-nav:focus-visible {
			opacity: 1;
			transform: translateY(0);
		}

		.hs-nav:hover {
			background: rgba(255, 255, 255, .18);
			transform: scale(1.06);
		}

		.hs-nav:active {
			transform: scale(.94);
			transition-duration: .09s;
		}

		.hs-nav-prev { left: clamp(12px, 1.8vw, 30px); }
		.hs-nav-next { right: clamp(12px, 1.8vw, 30px); }

		.hs-nav.swiper-button-disabled {
			opacity: 0 !important;
			pointer-events: none;
		}

		/* 干掉 Swiper 自带的字体图标箭头 */
		.hs-nav.swiper-button-next::after,
		.hs-nav.swiper-button-prev::after {
			content: none !important;
			display: none !important;
		}

		/* ── 7. 自动播放进度线 ──────────────────────────────────────────── */
		/* 底部有 6px 的 mask 渐隐，进度线抬到 6px 处才不会被吃掉 */
		.hs-progress {
			position: absolute;
			left: 0;
			right: 0;
			bottom: 6px;
			height: 2px;
			z-index: 7;
			/* 进度用自定义属性驱动：每帧只写一个变量，填充与端点一起动 */
			--p: 0;
			background: rgba(255, 255, 255, .07);
			pointer-events: none;
		}

		.hs-progress > i {
			display: block;
			height: 100%;
			width: 100%;
			transform: scaleX(var(--p));
			transform-origin: 0 50%;
			background: linear-gradient(90deg, var(--hs-accent), #ffd0b3);
			/* 光晕用 box-shadow 而不是 filter：它不随 scaleX 重算，每帧几乎零成本 */
			box-shadow: 0 0 10px rgba(255, 106, 61, .55);
			transition: opacity .35s var(--hs-ease);
		}

		/* 端点光点：走 translate，不会被 scaleX 压成椭圆 */
		.hs-progress > b {
			position: absolute;
			top: 50%;
			left: 0;
			width: 6px;
			height: 6px;
			margin: -3px 0 0 -3px;
			border-radius: 50%;
			background: #ffe6d6;
			box-shadow: 0 0 12px 2px rgba(255, 106, 61, .85);
			transform: translate3d(calc(var(--p) * 100vw), 0, 0);
			will-change: transform;
			transition: box-shadow .4s var(--hs-ease), opacity .35s var(--hs-ease);
		}

		/* 自动播放暂停时，进度条整体退到背景里：给用户一个明确的状态反馈 */
		.hs-progress.is-paused > i {
			opacity: .35;
		}

		.hs-progress.is-paused > b {
			box-shadow: none;
			opacity: .4;
		}

		/* ── 8. 胶片轨道 ────────────────────────────────────────────────── */
		.hs-rail {
			position: absolute !important;
			right: clamp(16px, 3.2vw, 64px);
			bottom: var(--hs-rail-b);
			width: min(44vw, 720px);
			height: var(--hs-rail-h);
			z-index: 6;
			/* 两端渐隐：胶片不再被硬切一刀，也暗示可继续滑动 */
			-webkit-mask-image: linear-gradient(90deg, transparent 0, #000 26px, #000 calc(100% - 26px), transparent 100%);
			mask-image: linear-gradient(90deg, transparent 0, #000 26px, #000 calc(100% - 26px), transparent 100%);
		}

		.hs-rail .swiper-slide {
			width: 148px;
			flex-shrink: 0;
		}

		.hs-card {
			position: relative;
			height: var(--hs-rail-h);
			border-radius: 10px;
			overflow: hidden;
			background: #101116;
			cursor: pointer;
			opacity: .55;
			transform: scale(.95);
			transition: opacity .4s var(--hs-ease), transform .5s var(--hs-ease-back), box-shadow .45s var(--hs-ease);
			-webkit-tap-highlight-color: transparent;
		}

		.hs-card img {
			display: block;
			width: 100%;
			height: 100%;
			object-fit: cover;
			user-select: none;
			-webkit-user-drag: none;
		}

		.hs-card::after {
			content: "";
			position: absolute;
			inset: 0;
			border-radius: 10px;
			border: 1px solid rgba(255, 255, 255, .09);
			pointer-events: none;
		}

		.hs-card:hover {
			opacity: .86;
			transform: scale(1);
		}

		.hs-card.swiper-slide-thumb-active {
			opacity: 1;
			transform: scale(1);
			box-shadow: 0 14px 32px -16px rgba(0, 0, 0, .95), 0 4px 20px -10px rgba(255, 106, 61, .65);
		}

		.hs-card.swiper-slide-thumb-active::after {
			border-color: rgba(255, 106, 61, .55);
		}

		.hs-card-t {
			position: absolute;
			left: 0;
			right: 0;
			bottom: 0;
			padding: 20px 8px 8px;
			font-family: var(--hs-sans);
			font-size: 11px;
			line-height: 1.25;
			color: #fff;
			background: linear-gradient(to top, rgba(0, 0, 0, .88), transparent);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}

		.hs-card-bar {
			position: absolute;
			left: 8px;
			right: 8px;
			bottom: 0;
			height: 2px;
			background: var(--hs-accent);
			transform: scaleX(0);
			transform-origin: 0 50%;
			transition: transform .5s var(--hs-ease-out);
		}

		.hs-card.swiper-slide-thumb-active .hs-card-bar {
			transform: scaleX(1);
		}

		/* ── 9. 换一批 ──────────────────────────────────────────────────── */
		.hs-refresh {
			position: absolute;
			top: clamp(70px, 10.5vh, 104px);
			right: clamp(16px, 3vw, 40px);
			z-index: 8;
			width: 44px;
			height: 44px;
			padding: 0;
			display: flex;
			align-items: center;
			justify-content: center;
			border-radius: 50%;
			color: #fff;
			background: var(--hs-glass);
			border: 1px solid var(--hs-line);
			-webkit-backdrop-filter: blur(14px);
			backdrop-filter: blur(14px);
			cursor: pointer;
			transition: transform .45s var(--hs-ease-back), background-color .28s, box-shadow .28s;
		}

		.hs-refresh svg {
			width: 18px;
			height: 18px;
			transition: transform .45s var(--hs-ease-back);
		}

		.hs-refresh:hover {
			background: rgba(255, 255, 255, .18);
			transform: translateY(-2px);
			box-shadow: 0 14px 30px -12px rgba(0, 0, 0, .8);
		}

		.hs-refresh:hover svg {
			transform: rotate(180deg);
		}

		.hs-refresh:active {
			transform: scale(.92);
			transition-duration: .09s;
		}

		.hs-refresh:disabled {
			opacity: .5;
			pointer-events: none;
		}

		.hs-refresh.is-spinning svg {
			animation: hs-spin 1s linear infinite;
		}

		@keyframes hs-spin {
			from { transform: rotate(0deg); }
			to   { transform: rotate(360deg); }
		}

		/* ── 10. 首屏加载遮罩 ───────────────────────────────────────────── */
		.misty-loading {
			position: fixed;
			inset: 0;
			z-index: 9999999;
			display: flex;
			flex-direction: column;
			align-items: center;
			justify-content: center;
			background:
				radial-gradient(70% 58% at 50% 40%, rgba(255, 106, 61, .10), transparent 70%),
				/* 底部一点冷调，跟暖光形成色温对比，避免整屏死黑 */
				radial-gradient(92% 80% at 50% 104%, rgba(58, 92, 150, .07), transparent 72%),
				#05060a;
			transition: opacity .55s var(--hs-ease-out, ease), transform .55s var(--hs-ease-out, ease);
			will-change: opacity, transform;
		}

		/* 揭开时轻微推近，像镜头拉开 —— 比单纯淡出更有收束感 */
		.misty-loading.is-out {
			opacity: 0;
			transform: scale(1.03);
			pointer-events: none;
		}

		.misty-loading h1 {
			margin: 0 0 clamp(1.3rem, 4vh, 2.2rem);
			font-family: var(--hs-serif, serif);
			font-size: clamp(1.5rem, 3.6vw, 3rem);
			font-weight: 700;
			letter-spacing: .2em;
			/* letter-spacing 会在末字后也留一格，用等量缩进把视觉拉回居中 */
			text-indent: .2em;
			text-transform: uppercase;
			color: #fff;
			/* 服务器名可能比遮罩晚到，先占住高度免得内容整体跳动 */
			min-height: 1.15em;
			opacity: 0;
			transform: scale(1.06);
			transition: opacity .9s var(--hs-ease-out, ease), transform 1.2s var(--hs-ease-out, ease);
		}

		.misty-loading h1.active {
			opacity: 1;
			transform: scale(1);
		}

		/* 不确定进度用的流动光带：加载耗时不可控，就不假装知道百分比 */
		.hs-loader {
			position: relative;
			width: min(220px, 44vw);
			height: 2px;
			border-radius: 2px;
			background: rgba(255, 255, 255, .12);
			overflow: hidden;
		}

		.hs-loader > i {
			position: absolute;
			top: 0;
			bottom: 0;
			left: 0;
			width: 42%;
			border-radius: 2px;
			background: linear-gradient(90deg,
				transparent,
				var(--hs-accent, #ff6a3d) 45%,
				#ffd0b3 70%,
				transparent);
			animation: hs-loader-sweep 1.4s var(--hs-ease, ease) infinite;
		}

		@keyframes hs-loader-sweep {
			0%   { transform: translateX(-110%); }
			100% { transform: translateX(260%); }
		}

		.hs-loader-tip {
			margin: clamp(.9rem, 2.4vh, 1.3rem) 0 0;
			font-family: var(--hs-sans, sans-serif);
			font-size: 12px;
			letter-spacing: .2em;
			text-indent: .2em;
			color: rgba(255, 255, 255, .42);
			animation: hs-tip-breathe 2.6s ease-in-out infinite;
		}

		@keyframes hs-tip-breathe {
			0%, 100% { opacity: .45; }
			50%      { opacity: .9; }
		}

		div.dialogContainer {
			z-index: 999999999 !important;
		}

		/* ── 11. 与 Emby 外壳融合 ───────────────────────────────────────── */
		.skinHeader-withBackground {
			right: 0 !important;
			background-color: transparent;
			background-image: linear-gradient(rgba(0, 0, 0, .64), transparent);
		}

		.skinHeader-withBackground.headroom-scrolling {
			background-color: transparent !important;
			background-image: linear-gradient(#000, transparent) !important;
		}

		:is(.theme-appletv:root, .theme-light:root) .skinHeader-withBackground {
			background-image: linear-gradient(rgba(255, 255, 255, .6), transparent) !important;
		}

		.view[data-type="home"]:not(.home-horiz) > div:nth-child(1) .scrollSlider.padded-top-page,
		.view-home-home:not(.home-horiz) > div:nth-child(1) .scrollSlider.padded-top-page {
			padding-top: 0 !important;
		}

		.view[data-type="home"]:not(.home-horiz) > div:nth-child(1) [is="emby-scroller"].flex,
		.view-home-home:not(.home-horiz) > div:nth-child(1) [is="emby-scroller"].flex {
			flex-wrap: nowrap;
			flex-direction: column;
		}

		@media (pointer: fine) {
			::-webkit-scrollbar { width: .3em !important; }
			div.overflowYScroll { scrollbar-width: auto; scrollbar-color: auto; }
		}

		/* ── 11.5 容器查询：字号跟随轮播区高度，而不是视口高度 ─────────── */
		/* 超宽屏（宽度极大但轮播区不高）时，纯 vw 字号会把文案顶出边界。
		   这里让字号同时受容器高度约束；不支持容器查询的浏览器自动回退到上面的 clamp。 */
		@supports (container-type: size) {
			/* 容器查询挂在 .hs-stage 上而不是每张 slide 上：
			   slide 是 Swiper 的布局单元，加 size containment 有塌高风险 */
			.hs-stage {
				container-type: size;
			}
			.hs-title {
				font-size: clamp(24px, min(4.6vw, 11cqh), 96px);
			}
			.hs-eyebrow {
				font-size: clamp(10px, min(1.05vw, 2.6cqh), 13px);
			}
			.hs-overview {
				font-size: clamp(12px, min(1.15vw, 3.2cqh), 16px);
			}
			.hs-copy {
				padding-bottom: clamp(26px, 8.2cqh, 80px);
				gap: clamp(5px, 1.6cqh, 12px);
			}
			.hs-btn {
				min-height: clamp(38px, 6cqh, 46px);
			}
		}

		/* ── 12. 响应式：移动端单列塌缩 ─────────────────────────────────── */
		/* 超大屏：标题与胶片同步放大，避免在大画布上显得单薄 */
		@media (min-width: 1700px) {
			.section00 { --hs-rail-h: 96px; }
			.hs-rail .swiper-slide { width: 168px; }
		}

		@media (max-width: 1199px) {
			.hs-rail { display: none; }
			.hs-copy { max-width: 72%; }
			/* 没有胶片轨道时页码落到底部，保持“第几张 / 共几张”的信息 */
			.hs-index {
				bottom: 13px;
				right: clamp(18px, 4vw, 28px);
				font-size: 10px;
				letter-spacing: .12em;
				color: rgba(255, 255, 255, .58);
			}
			.hs-index b { font-size: 12px; }
			.hs-index::before { width: 16px; }
		}

		@media (max-width: 899px) {
			.hs-copy {
				max-width: none;
				right: 0;
				padding-right: clamp(20px, 6vw, 40px);
				padding-bottom: clamp(38px, 6vh, 62px);
			}
			.hs-overview { -webkit-line-clamp: 2; }
			/* 竖版海报：主体在上半部，裁切重心放到顶部 */
			.hs-cover { object-position: center top; }
			.hs-lqip { background-position: center top; }
			.section00 { height: 100dvh !important; }
			.hs-nav { display: none; }
		}

		@media (max-width: 599px) {
			.hs-title { font-size: clamp(26px, 8.2vw, 40px); }
			.hs-actions { gap: 10px; width: 100%; }
			.hs-btn { flex: 1; min-width: 0; min-height: 48px; }
			.hs-eyebrow { letter-spacing: .08em; }
			.hs-scrim { background:
				linear-gradient(to top, rgba(4, 5, 8, .96) 4%, rgba(4, 5, 8, .62) 34%, transparent 68%),
				linear-gradient(to bottom, rgba(0, 0, 0, .42) 0%, rgba(0, 0, 0, .12) 12%, transparent 28%),
				radial-gradient(110% 70% at 8% 104%, rgba(255, 106, 61, .10), transparent 58%); }
			.hs-refresh { width: 40px; height: 40px; top: clamp(62px, 9vh, 84px); right: 12px; }
			.hs-refresh svg { width: 16px; height: 16px; }
		}

		@media (hover: none) {
			.hs-nav { display: none; }
			.hs-btn-ghost { -webkit-backdrop-filter: none; backdrop-filter: none; background: rgba(255, 255, 255, .16); }
		}

		/* 横屏矮屏（手机横放 / 平板分屏） */
		@media (max-height: 560px) and (min-width: 700px) {
			.section00 { height: 100dvh !important; min-height: 300px; }
			.hs-overview { display: none; }
			.hs-copy { padding-bottom: 36px; }
			.hs-rail { display: none; }
		}

		/* ── 12.5 极矮容器兜底（JS 实测高度 < 360px 时挂上 hs-compact）──── */
		.hs-compact .hs-title {
			font-size: clamp(20px, 2.6vw, 34px);
			-webkit-line-clamp: 1;
		}
		.hs-compact .hs-overview,
		.hs-compact .hs-tagline {
			display: none;
		}
		.hs-compact .hs-copy {
			gap: 6px;
			padding-bottom: clamp(18px, 4vh, 30px);
		}
		.hs-compact .hs-btn {
			min-height: 40px;
		}
		.hs-compact .hs-rail {
			height: 64px;
		}
		.hs-compact .hs-index {
			display: none;
		}
		.hs-compact .hs-card {
			height: 64px;
		}
		.hs-compact .hs-rail .swiper-slide {
			width: 112px;
		}

		/* ── 13. 无障碍：尊重系统减弱动效 ───────────────────────────────── */
		@media (prefers-reduced-motion: reduce) {
			.hs-slide,
			.hs-copy > *,
			.hs-card,
			.hs-btn,
			.hs-nav,
			.hs-refresh,
			.hs-card-bar,
			.hs-zoom,
			.hs-cover,
			.misty-loading h1 {
				animation: none !important;
				transition-duration: .01ms !important;
				transition-delay: 0ms !important;
			}
			/* 减弱动效时，光晕属于纯装饰的动态元素，直接不出现 */
			.hs-glow { display: none !important; }
			/* 加载态改成静态半透明条，配合文案说明「仍在进行」 */
			.hs-loader > i {
				animation: none !important;
				transform: none !important;
				width: 100%;
				opacity: .45;
			}
			.hs-loader-tip { animation: none !important; opacity: .6; }
			.misty-loading { transition-duration: .01ms !important; }
			.hs-progress { display: none; }
			.hs-copy > * { opacity: 1 !important; transform: none !important; }
			.swiper-slide-active .hs-zoom,
			.swiper-slide-active .hs-cover { animation: none !important; transform: none !important; }
		}

		/* ── 14. 高对比度 / 强制色彩模式 ────────────────────────────────── */
		@media (forced-colors: active) {
			.hs-btn, .hs-nav, .hs-refresh, .hs-card {
				border: 1px solid CanvasText;
			}
			.hs-scrim { display: none; }
		}
`;

		this.bindLifecycle();
	}

	static uid() {
		try {
			return ApiClient.getCurrentUserId() + '-' + ApiClient.serverId();
		} catch (e) {
			return 'anon';
		}
	}

	static readUser() {
		const fallback = { Policy: { EnableAllFolders: true, EnabledFolders: [] } };
		try {
			const raw = localStorage.getItem(ApiClient.getCurrentUserId() + '-swiperLibraryAccess');
			const parsed = raw ? JSON.parse(raw) : null;
			if (parsed && parsed.Policy) return parsed;
		} catch (e) { /* ignore */ }
		return fallback;
	}

	/* ═══════════════════════ 本地存储 ═══════════════════════ */

	static storeGet(key, fallback) {
		try {
			const raw = localStorage.getItem(key);
			if (!raw) return fallback;
			const val = JSON.parse(raw);
			return val == null ? fallback : val;
		} catch (e) {
			try { localStorage.removeItem(key); } catch (e2) { /* ignore */ }
			return fallback;
		}
	}

	static storeSet(key, value) {
		try {
			localStorage.setItem(key, JSON.stringify(value));
			return true;
		} catch (e) {
			return false;
		}
	}

	/* ═══════════════════════ 生命周期 ═══════════════════════ */

	static bindLifecycle() {
		document.addEventListener('viewbeforeshow', (e) => this.onViewShow(e));
		document.addEventListener('visibilitychange', () => this.onVisibility());
		window.addEventListener('pagehide', () => this.setReason('hidden', true), { passive: true });
		// bfcache 恢复时不会重跑脚本，也不会触发 visibilitychange，
		// 必须在这里把 pagehide 留下的暂停解掉
		window.addEventListener('pageshow', (e) => {
			if (e.persisted) this.setReason('hidden', false);
		}, { passive: true });

		/* 指针离开文档时，pointerout 的 relatedTarget 为 null。
		   它冒泡到 document，比元素上的 pointerleave 更不容易漏发。 */
		document.addEventListener('pointerout', (e) => {
			if (e.pointerType !== 'mouse') return;
			if (e.relatedTarget) return;   // 只是换了个元素，没离开页面
			this.setReason('hover', false);
			this.hideGlow();
		}, { passive: true });

		/* 指针活动记录。这份数据是「离开事件丢失」时的唯一旁证：
		   指针一旦离开窗口，pointermove 必然停止，所以「停住 + 最后位置贴边」
		   基本等于已经移出窗口。 */
		document.addEventListener('pointermove', (e) => {
			if (e.pointerType && e.pointerType !== 'mouse') return;
			this.lastPtrAt = Date.now();
			const m = 3;
			const W = window.innerWidth || 0;
			const H = window.innerHeight || 0;
			this.lastPtrEdge =
				e.clientX <= m || e.clientY <= m ||
				e.clientX >= W - m || e.clientY >= H - m;

			// 指针在轮播之外活动，说明它并不在画面上
			if (this.ap && this.ap.reasons.has('hover') && !(this.root && this.root.contains(e.target))) {
				this.setReason('hover', false);
			}
		}, { passive: true });

		/* 窗口失焦（点到任务栏、切到别的应用）时指针必然已不在画面上。
		   只绑一次：换一批会重建 root，放进 initEvent 会让监听在 window 上堆积。 */
		window.addEventListener('blur', () => {
			this.setReason('hover', false);
			this.hideGlow();
		}, { passive: true });

		this.startCssJsWatch();
		// 首帧先探一次，避免插件加载顺序问题
		requestAnimationFrame(() => this.probeHomeView());
	}

	static async onViewShow(e) {
		this.flag_cssjs = false;

		if (!e.detail || e.detail.type !== 'home') {
			this.pause();
			return;
		}

		// 正常情况事件由 view 元素派发；某些插件会直接在 document 上派发，
		// 此时回退到当前 HomeView，避免整段逻辑静默失效
		const target = e.target;
		const view = (target && target.nodeType === 1) ? target : this.findHomeView();
		if (!view) return;

		// 恢复的是缓存视图：只有当这个视图里确实还挂着自己的 root 才叫「已挂载」；
		// 视图被重建过、内容被清空时只 resume 会留下一片空白，必须重新挂载
		if (e.detail.isRestored) {
			if (this.root && this.rootView === view && view.contains(this.root)) {
				this.resume();
				this.setTitle();
				return;
			}
			await this.mount(view);
			return;
		}

		await this.mount(view);
	}

	static onVisibility() {
		if (!this.root) return;
		if (document.visibilityState === 'hidden') this.pause();
		else this.resume();
	}

	/* cssjs 插件首次可能不触发 viewbeforeshow，这里做兜底 */
	static startCssJsWatch() {
		const kill = setTimeout(() => { this.mutation_cssjs && this.mutation_cssjs.disconnect(); }, 15000);

		const mo = new MutationObserver(() => {
			if (!this.flag_cssjs) {
				mo.disconnect();
				clearTimeout(kill);
				return;
			}
			const view = this.findHomeView();
			if (view) {
				this.flag_cssjs = false;
				mo.disconnect();
				clearTimeout(kill);
				this.mount(view);
			}
		});

		// 只在 body 的子树上监听“节点结构”变化，不监听文本节点
		mo.observe(document.body, { childList: true, subtree: true });
		this.mutation_cssjs = mo;
	}

	static findHomeView() {
		const views = document.querySelectorAll('.view:not(.hide)');
		for (let i = 0; i < views.length; i++) {
			const vm = views[i].controller;
			if (vm && vm.constructor && vm.constructor.name === 'HomeView') return views[i];
		}
		return null;
	}

	static probeHomeView() {
		if (!this.flag_cssjs) return;
		const view = this.findHomeView();
		if (view) {
			this.flag_cssjs = false;
			this.mutation_cssjs && this.mutation_cssjs.disconnect();
			this.mount(view);
		}
	}

	/* ═══════════════════════ 挂载 ═══════════════════════ */

	static async mount(view) {
		if (!view || view.nodeType !== 1) return;

		/* 「已挂载」只能按「当前这个 home 视图里有没有自己的 root」判断。
		   Emby 的视图容器是 3 个轮转槽位：切走的首页只是被加上 hide，
		   DOM（连同上一轮插入的 .hs-root）仍连着 document，直到该槽位被下一次
		   导航复用才 replaceChild 掉。所以 document.contains(this.root) 会误报：
		   点回首页时当前新视图其实是空的，这里却直接 return —— 轮播整块消失。
		   再点一次首页时旧槽位被回收、旧 root 一并移除，于是又能挂上，
		   表现出来就是「重试一次就好了」。 */
		if (this.root && this.rootView === view && view.contains(this.root)) {
			this.resume();
			this.setTitle();
			return;
		}

		if (this.mounting) {
			// 正在挂载中：记下最新请求，等这一轮结束再按最新视图补挂，
			// 不能像以前那样直接丢弃（丢弃后没有任何人重试）
			this._pendingMountView = view;
			return;
		}
		this.mounting = true;

		CommonUtils.cleanCacheEveryDay();

		/* 只有「冷启动」才值得用全屏遮罩换掉不确定性：
		   数据要现拉，页面可能空几百毫秒。
		   命中缓存时数据是现成的，唯一的不确定只是首图解碼，
		   那点时间用低清占位图顶着就行，不该再糊一层全屏 spinner。 */
		const warm = this.hasCache();
		const splash = warm ? 0 : setTimeout(() => {
			try { this.showSplash(); } catch (e) { /* ignore */ }
		}, 350);

		try {
			const data = await this.getLibItems(false);
			const items = data && data[0] && data[0].data ? data[0].data : [];
			if (!items.length) throw new Error('没有可用条目');

			const insertPoint = await this.waitFor(view, ['.sections', '.homeSectionsContainer'], 8000);
			if (!insertPoint || !insertPoint.parentNode) throw new Error('找不到插入位置');

			this.Alldata = data;
			this.itemMap = new Map(items.map((it) => [String(it.Id), it]));

			// 走到这里说明当前视图里没有可用的 root，旧的那份属于已隐藏的废弃页面：
			// 先销毁实例、把节点摘掉，避免 Swiper 监听和看不见的 DOM 持续堆积
			this.disposeRoot();

			const root = this.buildBanner(data);
			insertPoint.parentNode.insertBefore(root, insertPoint);

			this.root = root;
			this.rootView = view;
			this.mounted = true;
			this.initSwiper(root);
			this.initEvent(root);
			this.setTitle();
		} catch (err) {
			console.warn('[HomeSwiper] 挂载失败：', err && err.message);
			this.teardownStyles();
		} finally {
			clearTimeout(splash);
			this.mounting = false;
			// 注意：这里不再直接 hideSplash —— 要等首张主图真正可绘制
			this.settleSplash();

			// 挂载期间又有新的视图请求进来：按最新的那个再补一次
			const pending = this._pendingMountView;
			this._pendingMountView = null;
			if (pending && pending !== view && pending.isConnected) this.mount(pending);
		}
	}

	/* 丢弃上一轮的 root（含 Swiper 实例）。调用方必须已确认当前视图里没有它。 */
	static disposeRoot() {
		if (!this.root) return;
		try { this.destroyCarousel(); } catch (e) { /* ignore */ }
		try { if (this.root.parentNode) this.root.remove(); } catch (e) { /* ignore */ }
		this.root = null;
		this.rootView = null;
		this.mounted = false;
	}

	static teardownStyles() {
		const a = document.getElementById('customCss');
		const b = document.getElementById('SwiperCss');
		if (a && !this.root) a.remove();
		if (b && !this.root) b.remove();
	}

	static setTitle() {
		try { Emby.Page.setTitle('\u6BCF\u65E5\u63A8\u8350'); } catch (e) { /* ignore */ }
	}

	/* 等待元素出现：MutationObserver 替代 100ms 轮询 */
	static waitFor(root, selectors, timeout) {
		const list = Array.isArray(selectors) ? selectors : [selectors];
		const hit = () => {
			for (let i = 0; i < list.length; i++) {
				const el = root.querySelector(list[i]);
				if (el) return el;
			}
			return null;
		};

		const immediate = hit();
		if (immediate) return Promise.resolve(immediate);

		return new Promise((resolve) => {
			let done = false;
			const finish = (el) => {
				if (done) return;
				done = true;
				mo.disconnect();
				clearTimeout(timer);
				resolve(el);
			};
			const mo = new MutationObserver(() => {
				const el = hit();
				if (el) finish(el);
			});
			mo.observe(root, { childList: true, subtree: true });
			const timer = setTimeout(() => finish(hit()), timeout || 8000);
		});
	}

	/* ═══════════════════════ 加载遮罩 ═══════════════════════ */

	static hasCache() {
		try { return !!localStorage.getItem(this.cacheKey); } catch (e) { return false; }
	}

	static showSplash() {
		if (this.loadFlag || document.querySelector('.misty-loading')) return;
		this.loadFlag = true;

		const html = '<div class="misty-loading" role="status" aria-live="polite" aria-label="\u6B63\u5728\u52A0\u8F7D\u63A8\u8350\u5185\u5BB9">' +
			'<h1></h1>' +
			'<div class="hs-loader" aria-hidden="true"><i></i></div>' +
			'<p class="hs-loader-tip">\u6B63\u5728\u51C6\u5907\u4ECA\u65E5\u63A8\u8350</p>' +
		'</div>';

		document.body.insertAdjacentHTML('beforeend', html);
		const el = document.querySelector('.misty-loading');
		if (el) el.classList.add('active');

		// 遮罩自身也设硬超时，任何情况下都不会永久黑屏
		clearTimeout(this._splashGuard);
		this._splashGuard = setTimeout(() => this.hideSplash(), 12000);

		const h1 = document.querySelector('.misty-loading h1');
		if (!h1) return;

		// 上次拿到的服务器名先顶上，避免遮罩里空着一块等网络
		if (this.serverName) {
			h1.textContent = this.serverName;
			h1.setAttribute('title', this.serverName);
			h1.classList.add('active');
		}

		ApiClient.serverName().then((name) => {
			if (name) this.serverName = name;
			if (!h1.isConnected) return;
			if (name) {
				h1.textContent = name;
				h1.setAttribute('title', name);
			}
			h1.classList.add('active');
		}).catch(() => {
			if (h1.isConnected) h1.classList.add('active');
		});
	}

	/* 首图就绪后才揭开遮罩。
	 *
	 * 只在「遮罩真的挡着屏」时才需要等：冷启动数据慢，遮罩在场，
	 * 此时揭开太早会看到黑底或半张图。
	 * 热启动（缓存命中）从来不放遮罩，这里直接返回 —— 之前无条件
	 * showSplash() 会把每一次回首页都变成一次全屏加载，正是这次的病根。 */
	static settleSplash() {
		const root = this.root;
		const img = root && root.querySelector('.hs-cover');
		// 挂载失败时也要把可能还在的遮罩收掉
		if (!img) return this.hideSplash();
		if (!this.loadFlag) return;

		const finish = () => {
			requestAnimationFrame(() => {
				requestAnimationFrame(() => this.hideSplash());
			});
		};

		if (img.complete && img.naturalWidth > 0) return finish();

		let done = false;
		const onReady = () => {
			if (done) return;
			done = true;
			clearTimeout(this._splashWait);
			finish();
		};

		img.addEventListener('load', onReady, { once: true });
		img.addEventListener('error', onReady, { once: true });
		// 网络再慢也不能一直挡着：到点就先揭开，后续图片让浏览器自己加载
		clearTimeout(this._splashWait);
		this._splashWait = setTimeout(onReady, 6000);
	}

	static hideSplash() {
		clearTimeout(this._splashGuard);
		clearTimeout(this._splashWait);
		const el = document.querySelector('.misty-loading');
		this.loadFlag = false;
		if (!el) return;

		let removed = false;
		const drop = () => {
			if (removed) return;
			removed = true;
			el.remove();
		};

		// 交给 CSS：淡出 + 极轻的推近，像镜头拉开
		el.classList.add('is-out');
		el.addEventListener('transitionend', drop, { once: true });
		setTimeout(drop, 800); // 兜底：transition 被打断时也能移除
	}

	/* ═══════════════════════ 数据 ═══════════════════════ */

	/* 把各种写法归一成一个去重的 Id 列表：
	   数组 / 单个字符串 / 逗号或空格分隔的字符串，外加 parentId、
	   parentLibraryId、libraryIds 三个别名变量。 */
	static resolveLibraryIds() {
		const groups = [this.targetLibraryIds, this.parentId, this.parentLibraryId, this.libraryIds];
		const out = [];
		for (let i = 0; i < groups.length; i++) {
			const g = groups[i];
			if (g === null || g === undefined || g === '') continue;
			const arr = Array.isArray(g) ? g : [g];
			for (let j = 0; j < arr.length; j++) {
				const v = arr[j];
				if (v === null || v === undefined) continue;
				const parts = String(v).split(/[\s,;]+/);
				for (let k = 0; k < parts.length; k++) {
					const t = parts[k].trim();
					if (t && out.indexOf(t) === -1) out.push(t);
				}
			}
		}
		return out;
	}

	static async getLibItems(refreshFlag) {
		if (!refreshFlag) {
			const cached = this.storeGet(this.cacheKey, null);
			if (Array.isArray(cached) && cached.length && cached[0] && Array.isArray(cached[0].data) && cached[0].data.length) {
				return cached;
			}
		}

		const items = await this.fetchAndValidate();

		if (items.length) {
			const payload = [{ data: items, Id: 0 }];
			this.storeSet(this.cacheKey, payload);
			try { localStorage.setItem('CACHE|Movies-Date', String(Date.now())); } catch (e) { /* ignore */ }
			this.saveImgCache();
			return payload;
		}
		return [];
	}

	static async fetchAndValidate() {
		let libs = [];
		try {
			const res = await this.withTimeout(ApiClient.getUserViews({}, ApiClient.getCurrentUserId()), this.fetchTimeout, '媒体库列表');
			libs = (res && res.Items) || [];
		} catch (e) {
			console.warn('[HomeSwiper] 获取媒体库失败：', e && e.message);
			return [];
		}
		if (!libs.length) return [];

		const policy = (this.user && this.user.Policy) || { EnableAllFolders: true, EnabledFolders: [] };
		const allowed = policy.EnableAllFolders
			? libs
			: libs.filter((l) => (policy.EnabledFolders || []).indexOf(l.Guid) > -1);

		const want = this.resolveLibraryIds();
		const targets = want.length
			? allowed.filter((l) => want.indexOf(l.Id) > -1 || (l.Guid && want.indexOf(l.Guid) > -1))
			: [];

		if (targets.length) {
			console.info('[HomeSwiper] 媒体库筛选生效：' +
				targets.map((l) => l.Name + '(' + l.Id + ')').join('、') +
				(want.length > targets.length ? '；其余 ' + (want.length - targets.length) + ' 个配置值未匹配' : ''));
			const per = Math.ceil(this.showItemNum / targets.length);
			const chunks = await Promise.all(targets.map((lib) => this.collectForLibrary(lib, per)));
			return this.shuffle([].concat.apply([], chunks)).slice(0, this.showItemNum);
		}

		/* 配了值却一个都没命中：以前这里直接静默退回全库，表现就是
		   「填了 parentId 还是所有媒体库的内容」。现在必须把候选清单打出来，
		   方便一眼看出是 Id 填错、变量名填错，还是这个库对当前用户不可见。 */
		if (want.length) {
			console.warn(
				'[HomeSwiper] 媒体库筛选未命中，本次退回全部媒体库。\n' +
				'  当前配置值：' + JSON.stringify(want) + '\n' +
				'  当前用户可见媒体库（把 Id 或 Guid 填进 targetLibraryIds 即可）：\n' +
				allowed.map((l) => '   · ' + l.Name + '  Id=' + l.Id + (l.Guid ? '  Guid=' + l.Guid : '')).join('\n') + '\n' +
				'  提示：控制台执行 HomeSwiperLibs() 可随时打印这张表。'
			);
		} else {
			console.info('[HomeSwiper] 媒体库筛选：未配置，从所有媒体库取');
		}

		return this.collectGlobal(this.showItemNum);
	}

	static async collectForLibrary(lib, target) {
		const out = [];
		for (let round = 0; round < 3 && out.length < target; round++) {
			const need = target - out.length;
			let items = [];
			try {
				items = await this.queryItems(lib.Id, Math.min(80, Math.max(24, need * 4)));
			} catch (e) {
				console.warn('[HomeSwiper] 媒体库 ' + lib.Name + ' 拉取失败：', e && e.message);
				break;
			}
			if (!items.length) break;
			const seen = new Set(out.map((i) => i.Id));
			const fresh = items.filter((i) => !seen.has(i.Id));
			const picked = await this.pickValid(fresh, need);
			out.push.apply(out, picked);
		}
		return out;
	}

	static async collectGlobal(target) {
		const out = [];
		for (let round = 0; round < 3 && out.length < target; round++) {
			const need = target - out.length;
			let items = [];
			try {
				items = await this.queryItems(null, Math.min(120, Math.max(30, need * 4)));
			} catch (e) {
				console.warn('[HomeSwiper] 拉取条目失败：', e && e.message);
				break;
			}
			if (!items.length) break;
			const seen = new Set(out.map((i) => i.Id));
			const fresh = items.filter((i) => !seen.has(i.Id));
			const picked = await this.pickValid(fresh, need);
			out.push.apply(out, picked);
		}
		return out;
	}

	static async queryItems(parentId, limit) {
		const query = Object.assign({}, this.itemQuery, { Limit: limit });
		if (parentId) query.ParentId = parentId;
		const res = await this.withTimeout(
			ApiClient.getItems(ApiClient.getCurrentUserId(), query),
			this.fetchTimeout,
			'条目列表'
		);
		return (res && res.Items) || [];
	}

	/* 并发池 + 提前退出：凑够 need 个就停，不再校验剩余条目 */
	static async pickValid(list, need) {
		const out = [];
		if (!list.length || need <= 0) return out;

		let cursor = 0;
		const workerCount = Math.min(this.validateConcurrency, list.length);
		const workers = [];

		for (let w = 0; w < workerCount; w++) {
			workers.push((async () => {
				while (out.length < need && cursor < list.length) {
					const item = list[cursor++];
					const ok = await this.validateItem(item).catch(() => false);
					if (ok && out.length < need) out.push(item);
				}
			})());
		}

		await Promise.all(workers);
		return out;
	}

	/* 校验背景图宽度：请求 maxWidth = minWidth，返回宽度 >= minWidth 即为高清
	   语义与原实现完全一致，但下载量从「原图」降到「最多 1500px」 */
	static validateItem(item) {
		const tag = (item.BackdropImageTags || [])[0];
		if (!tag) return Promise.resolve(false);

		const hit = this.imgCache[item.Id];
		if (hit && hit.t === tag) return Promise.resolve(hit.ok === 1);

		const url = this.imgUrl(item, 'Backdrop', this.minImageWidth, tag);
		return this.probe(url, this.minImageWidth).then((ok) => {
			this.imgCache[item.Id] = { t: tag, ok: ok ? 1 : 0 };
			return ok;
		});
	}

	/* 轻量探针：不保留 Image 引用，超时/成功都立刻解绑回调 */
	static probe(url, minWidth) {
		return new Promise((resolve) => {
			if (!url) return resolve(false);
			const img = new Image();
			let settled = false;
			const done = (ok) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				img.onload = null;
				img.onerror = null;
				resolve(ok);
			};
			const timer = setTimeout(() => done(false), HomeSwiper.validateTimeout);
			img.decoding = 'async';
			img.onload = () => done(img.naturalWidth >= minWidth);
			img.onerror = () => done(false);
			img.src = url;
		});
	}

	static saveImgCache() {
		const entries = Object.keys(this.imgCache);
		if (entries.length > 500) {
			// 只保留最近 500 条，防止 localStorage 膨胀
			const trimmed = {};
			entries.slice(-500).forEach((k) => { trimmed[k] = this.imgCache[k]; });
			this.imgCache = trimmed;
		}
		this.storeSet(this.imgCacheKey, this.imgCache);
	}

	static withTimeout(promise, ms, label) {
		let timer;
		return Promise.race([
			Promise.resolve(promise).finally(() => clearTimeout(timer)),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error((label || '请求') + '超时')), ms);
			})
		]);
	}

	/* ═══════════════════════ 渲染 ═══════════════════════ */

	static esc(str) {
		if (str == null) return '';
		return String(str).replace(/[&<>"']/g, (c) => ({
			'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
		}[c]));
	}

	/* 简介类字段：先剥标签再转义，避免把 <b>/<br> 当文字显示，同时杜绝注入 */
	static plain(str) {
		if (str == null) return '';
		return this.esc(String(str).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
	}

	/* 兼容旧 API：返回图片 URL */
	static getImageUrl(item, options) {
		const opts = options || {};
		return this.imgUrl(item, opts.type || 'Backdrop', opts.maxWidth || 1920);
	}

	static imgUrl(item, type, width, tag) {
		if (!item) return '';
		const tags = item.ImageTags || {};
		const t = tag || (type === 'Backdrop' ? (item.BackdropImageTags || [])[0] : tags[type]);
		if (!t) return '';
		try {
			return ApiClient.getImageUrl(item.Id, {
				type: type,
				maxWidth: width,
				tag: t,
				adjustForPixelRatio: false
			}) || '';
		} catch (e) {
			return '';
		}
	}

	static srcset(item, type, widths) {
		const parts = [];
		for (let i = 0; i < widths.length; i++) {
			const u = this.imgUrl(item, type, widths[i]);
			if (u) parts.push(u + ' ' + widths[i] + 'w');
		}
		return parts.join(',');
	}

	/* 兼容旧 API */
	static checkImageSize(imageUrl) {
		return this.probe(imageUrl, this.minImageWidth).then((ok) => ({ valid: ok }));
	}

	static buildMeta(item) {
		const bits = [];
		if (item.Type === 'Series') bits.push('<span class="hs-badge">\u5267\u96C6</span>');
		else if (item.Type === 'Movie') bits.push('<span class="hs-badge">\u7535\u5F71</span>');

		if (item.ProductionYear) bits.push('<span>' + item.ProductionYear + '</span>');
		if (item.OfficialRating) bits.push('<span>' + this.esc(item.OfficialRating) + '</span>');
		if (item.CommunityRating) {
			bits.push('<span class="hs-score">' + Number(item.CommunityRating).toFixed(1) + '</span>');
		}
		if (!bits.length) return '';
		return '<div class="hs-eyebrow">' + bits.join('<i class="hs-dot" aria-hidden="true"></i>') + '</div>';
	}

	static buildSlide(item, index, total) {
		const id = this.esc(item.Id);
		const name = this.esc(item.Name || '');
		const overview = this.plain(item.Overview);
		const tagline = this.plain((item.Taglines && item.Taglines[0]) || '');

		const backdrop = this.imgUrl(item, 'Backdrop', 1600);
		if (!backdrop) return '';

		// 说明：旧版每张幻灯片还会额外拉一张 Logo 图（20 条 = 20 个额外请求），
		// 与宋体大标题视觉重复，这里移除；如需恢复，把 <img class="hs-logo"> 加回即可。
		const primary = this.imgUrl(item, 'Primary', 960);

		const eager = index === 0;
		const loadAttr = eager ? 'eager' : 'lazy';
		const priority = eager ? ' fetchpriority="high"' : '';

		const sourceBlock = (primary && primary !== backdrop)
			? '<source media="(max-width: 999px)" srcset="' + this.srcset(item, 'Primary', [480, 720, 960, 1200]) + '" sizes="100vw">'
			: '';

		/* 极低分辨率占位：64px 的同一张背景图，被拉伸 30 倍后天然是一层柔和色块。
		   它只在「不挡屏的进入方式」里起作用（缓存命中时），否则用户会先看到一帧黑底。
		   只给前两张加，避免为瞬间看不到的页多发请求。 */
		const lqip = index < 2 ? this.imgUrl(item, 'Backdrop', 64) : '';

		return '<div class="swiper-slide hs-slide" role="group" aria-roledescription="\u5E7B\u706F\u7247" aria-label="' + (index + 1) + ' / ' + total + '">' +
			'<div class="hs-zoom">' +
				(lqip ? '<div class="hs-lqip" aria-hidden="true" style="background-image:url(\'' + this.esc(lqip) + '\')"></div>' : '') +
				'<picture>' +
				sourceBlock +
				'<img class="hs-cover" src="' + backdrop + '" srcset="' + this.srcset(item, 'Backdrop', [640, 960, 1280, 1600, 1920, 2400]) + '" sizes="100vw"' +
				' alt="" aria-hidden="true" loading="' + loadAttr + '" decoding="async" draggable="false"' + priority + '>' +
			'</picture></div>' +
			'<div class="hs-scrim" aria-hidden="true"></div>' +
			'<div class="hs-copy">' +
				this.buildMeta(item) +
				'<h2 class="hs-title">' + name + '</h2>' +
				(tagline ? '<p class="hs-tagline">' + tagline + '</p>' : '') +
				(overview ? '<p class="hs-overview">' + overview + '</p>' : '') +
				'<div class="hs-actions">' +
					'<button type="button" class="hs-btn hs-btn-primary" data-action="play" data-id="' + id + '" tabindex="-1" aria-label="\u64AD\u653E ' + name + '">' +
						'<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>' +
						'<span>\u64AD\u653E</span></button>' +
					'<button type="button" class="hs-btn hs-btn-ghost" data-action="detail" data-id="' + id + '" tabindex="-1" aria-label="\u67E5\u770B ' + name + ' \u8BE6\u60C5">' +
						'<span>\u8BE6\u60C5</span></button>' +
				'</div>' +
			'</div>' +
		'</div>';
	}

	static buildCard(item, index) {
		const thumb = this.imgUrl(item, 'Backdrop', 320);
		if (!thumb) return '';
		const name = this.esc(item.Name || '');
		return '<div class="swiper-slide hs-card" data-index="' + index + '" role="button" tabindex="0" aria-label="\u5207\u6362\u5230 ' + name + '">' +
			'<img src="' + thumb + '" srcset="' + this.srcset(item, 'Backdrop', [220, 320, 460]) + '" sizes="(min-width: 1320px) 160px, 148px"' +
			' alt="" loading="lazy" decoding="async" draggable="false">' +
			'<span class="hs-card-t">' + name + '</span>' +
			'<i class="hs-card-bar" aria-hidden="true"></i>' +
		'</div>';
	}

	static initBanner(data) {
		return this.buildBanner(data || this.Alldata);
	}

	static buildBanner(Alldata) {
		this.ensureStyles();

		const raw = (Alldata && Alldata[0] && Alldata[0].data) || [];
		// 先统一过滤一次，保证主轮播与胶片轨道的条目一一对应
		const items = raw.filter((it) => !!this.imgUrl(it, 'Backdrop', 64));
		this.renderItems = items;
		const total = items.length;

		let slides = '';
		let cards = '';
		for (let i = 0; i < total; i++) {
			slides += this.buildSlide(items[i], i, total);
			cards += this.buildCard(items[i], i);
		}

		const root = document.createElement('div');
		root.className = 'verticalSection verticalSection-cards section00 hs-root focusable';
		root.setAttribute('data-focusabletype', 'nearest');
		root.setAttribute('role', 'region');
		root.setAttribute('aria-roledescription', '\u8F6E\u64AD');
		root.setAttribute('aria-label', '\u6BCF\u65E5\u63A8\u8350');

		root.innerHTML =
			'<div class="hs-stage">' +
				'<div class="swiper hs-hero">' +
					'<div class="swiper-wrapper">' + slides + '</div>' +
					'<button type="button" class="hs-nav hs-nav-prev swiper-button-prev" aria-label="\u4E0A\u4E00\u5F20">' +
						'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button>' +
					'<button type="button" class="hs-nav hs-nav-next swiper-button-next" aria-label="\u4E0B\u4E00\u5F20">' +
						'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button>' +
					'<div class="hs-progress" aria-hidden="true"><i></i><b></b></div>' +
				'</div>' +
				'<div class="hs-glow" aria-hidden="true"></div>' +
				'<div class="hs-rail swiper" role="group" aria-label="\u5FEB\u901F\u5207\u6362">' +
					'<div class="swiper-wrapper">' + cards + '</div>' +
				'</div>' +
				'<div class="hs-grain" aria-hidden="true"></div>' +
				'<div class="hs-index" aria-hidden="true">' +
					'<b>01</b><span class="hs-index-sep">/</span><span>' + String(total).padStart(2, '0') + '</span>' +
				'</div>' +
			'</div>' +
			'<button type="button" class="hs-refresh" title="\u6362\u4E00\u6279" aria-label="\u6362\u4E00\u6279\u63A8\u8350">' +
				'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
				'<path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"/></svg></button>';

		return root;
	}

	/* ═══════════════════════ 轮播实例 ═══════════════════════ */

	static initSwiper(root) {
		const heroEl = root.querySelector('.hs-hero');
		const railEl = root.querySelector('.hs-rail');
		const items = (this.Alldata && this.Alldata[0] && this.Alldata[0].data) || [];

		if (!heroEl || !railEl || !items.length) return;

		// 全新实例：旧 root 被整个替换，任何残留的暂停原因都必须清掉，
		// 否则新实例一挂载就是冻结态
		this.resetAutoplay();

		const reduce = this.reduceMotion;
		const speed = reduce ? 0 : this.slideSpeed;
		const enableLoop = items.length > 2;

		/* ---- 缩略胶片轨道（必须先于主轮播创建） ---- */
		this.rail = new Swiper(railEl, {
			slidesPerView: 'auto',
			spaceBetween: 12,
			freeMode: false,
			watchSlidesProgress: false,
			slideToClickedSlide: false,
			speed: reduce ? 0 : 420,
			// 关闭 a11y 模块，否则它会用 "1 / 20" 覆盖胶片卡自己的 aria-label
			a11y: { enabled: false }
		});
		this.primeSwiper(this.rail);

		/* ---- 主轮播 ---- */
		this.hero = new Swiper(heroEl, {
			loop: enableLoop,
			loopedSlides: 2,
			// 关键：Swiper 11 默认 true，会在动画期间直接吞掉 slideNext/slidePrev，
			// 导致“必须等切换完才能点下一张”。关掉它才能连续点击。
			loopPreventsSliding: false,
			speed: speed,
			spaceBetween: 0,
			grabCursor: true,
			// 拖动后不要误触发按钮点击（阈值内仍可正常点）
			preventClicks: true,
			preventClicksPropagation: false,
			watchSlidesProgress: true,
			resistanceRatio: 0.85,
			keyboard: { enabled: true, onlyInViewport: true },
			a11y: { enabled: true, prevSlideMessage: '\u4E0A\u4E00\u5F20', nextSlideMessage: '\u4E0B\u4E00\u5F20' },
			navigation: {
				nextEl: heroEl.querySelector('.hs-nav-next'),
				prevEl: heroEl.querySelector('.hs-nav-prev')
			},
			thumbs: { swiper: this.rail, multipleActiveThumbs: false },
			// 自动播放由自有时钟驱动，这里必须关掉 Swiper 的 autoplay 模块，
			// 否则它内部的 g/paused 状态会和我们抢同一个进度条
			autoplay: false,
			on: {
				slideChange: (sw) => this.onSlideChange(sw),
				init: (sw) => {
					const bar = sw.el.querySelector('.hs-progress');
					if (bar) bar.style.setProperty('--p', '0');
					if (bar) bar.__hsP = 0;
					this.onSlideChange(sw);
				}
			}
		});

		// 首帧后强制校准一次：Emby 视图淡入时容器宽度可能为 0，
		// 且该构建的 slides 集合要等 update() 才填充
		this.primeSwiper(this.hero);
		requestAnimationFrame(() => {
			this.primeSwiper(this.hero);
			this.hero && this.onSlideChange(this.hero);
		});

		this.observeVisibility(root);
		this.watchDensity(root);
		this.initGlow(root);
		this.bindLqip(root);
		this.apStart();
	}

	/* 实测容器高度：过矮时切到紧凑排版（隐藏简介/缩小标题），
	   避免内容被 overflow:hidden 从顶部裁掉 */
	static watchDensity(root) {
		this.adaptDensity(root);
		requestAnimationFrame(() => this.adaptDensity(root));
		if (!('ResizeObserver' in window)) return;
		this._ro && this._ro.disconnect();
		let raf = 0;
		this._ro = new ResizeObserver(() => {
			if (raf) return;
			raf = requestAnimationFrame(() => {
				raf = 0;
				this.adaptDensity(root);
			});
		});
		this._ro.observe(root);
	}

	static adaptDensity(root) {
		if (!root || !root.isConnected) return;
		const h = root.clientHeight;
		if (!h) return;
		const compact = h < 360;
		if (root.classList.contains('hs-compact') !== compact) {
			root.classList.toggle('hs-compact', compact);
		}
	}

	/* 确保 Swiper 内部 slides 集合与真实 DOM 对齐，并重算尺寸 */
	static primeSwiper(sw) {
		if (!sw || sw.destroyed) return;
		try {
			if (!sw.slides || !sw.slides.length) sw.recalcSlides();
			sw.update();
		} catch (e) { /* 布局未就绪时忽略，rAF 里会再试 */ }
	}

	/* 用真实 DOM 而不是 swiper.slides：克隆页、循环模式下索引与 DOM 一致，
	   但 slides 集合在部分构建里初始化时为空，直接查 DOM 最稳 */
	static onSlideChange(sw) {
		/* 计时与进度必须在「切页这一刻」归零，不能等到时钟下一次推进才写。
		   时钟在悬停/不可见时是停的，如果只改 elapsed，进度条会停在旧值上，
		   等指针离开、时钟恢复的那一帧才突然跳回去 —— 也就是「页面已经换了，
		   进度条过一会儿才跳变」。 */
		if (this.ap) this.ap.elapsed = 0;
		this.setProgress(0);

		const slides = sw.el.querySelectorAll('.swiper-slide');
		if (!slides.length) return;
		// 自动播放中的轮播不应该持续朗读，交给用户主动浏览
		if (sw.el.getAttribute('aria-live') !== 'off') sw.el.setAttribute('aria-live', 'off');

		const active = slides[sw.activeIndex] || null;

		for (let i = 0; i < slides.length; i++) {
			const s = slides[i];
			const on = s === active;
			const btns = s.querySelectorAll('.hs-actions button');
			for (let b = 0; b < btns.length; b++) btns[b].tabIndex = on ? 0 : -1;
			s.classList.toggle('hs-current', on);
		}

		// 胶片轨道用 roving tabindex：20 张卡只保留 1 个 Tab 落点，
		// 否则从标题按 Tab 要按 20 次才能走到页面下一个区块
		const cards = this.root ? this.root.querySelectorAll('.hs-card') : [];
		for (let i = 0; i < cards.length; i++) {
			const on = i === sw.realIndex;
			cards[i].tabIndex = on ? 0 : -1;
			if (on) cards[i].setAttribute('aria-current', 'true');
			else cards[i].removeAttribute('aria-current');
		}

		this.warmNeighbors(sw);
		this.updateIndex(sw);
	}

	/* 页码联动。用 WAAPI 做一次上浮，避免为了重启动画去读一次布局 */
	static updateIndex(sw) {
		const root = this.root || sw.el.closest('.hs-root');
		const num = root && root.querySelector('.hs-index b');
		if (!num) return;

		const next = String(sw.realIndex + 1).padStart(2, '0');
		if (num.textContent === next) return;
		num.textContent = next;

		if (this.reduceMotion || !num.animate) return;
		num.animate(
			[
				{ transform: 'translateY(.5em)', opacity: 0 },
				{ transform: 'none', opacity: 1 }
			],
			{ duration: 480, easing: 'cubic-bezier(.16,1,.3,1)' }
		);
	}

	/* 跟随指针的柔光。lerp 缓动 + 单个 rAF 循环，只写 transform；
	   减弱动效、触摸设备一律不启用。
	   性能兜底只留 <=2 核：这层是一次合成位移 + 一张渐变，
	   原先 <=4 的阈值会让大量普通台式机/笔记本直接被判成「不配拥有光晕」 */
	static initGlow(root) {
		/* 每次挂载都会走一遍这里，提示只打一次，避免来回切页把控制台刷满 */
		const notice = (why) => {
			if (this._glowNotice === why) return;
			this._glowNotice = why;
			console.info('[HomeSwiper] 指针光晕未启用：' + why);
		};

		if (this.reduceMotion) { notice('系统开启了「减弱动效」'); return; }
		if (!window.matchMedia || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
			notice('当前设备不是精确指针（鼠标）环境');
			return;
		}
		if (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2) {
			notice('CPU 线程数 <= 2');
			return;
		}

		const glow = root.querySelector('.hs-glow');
		if (!glow) return;
		// 同一节点重复初始化会叠出两套监听和两个 rAF 循环，互相抢写 transform
		if (root.__hsGlowOff) return;

		let raf = 0;
		let size = 0;
		let px = 0;
		let py = 0;
		let cx = 0;
		let cy = 0;
		let tracking = false;

		/* 尺寸随视口变（width: min(62vw, ...)），每次重新进场都要重量一次，
		   否则窗口缩放后光晕圆心会整体偏移半个差值 */
		const measure = () => {
			const w = glow.offsetWidth;
			if (w > 0) size = w;
			else if (!size) size = 520;
		};

		const step = () => {
			const r = root.getBoundingClientRect();
			const tx = px - r.left;
			const ty = py - r.top;
			cx += (tx - cx) * 0.14;
			cy += (ty - cy) * 0.14;
			glow.style.transform =
				'translate3d(' + (cx - size / 2).toFixed(1) + 'px,' + (cy - size / 2).toFixed(1) + 'px,0)';
			if (Math.abs(tx - cx) > 0.6 || Math.abs(ty - cy) > 0.6) {
				raf = requestAnimationFrame(step);
			} else {
				raf = 0;
			}
		};

		const off = () => {
			tracking = false;
			glow.classList.remove('is-on');
			if (raf) {
				cancelAnimationFrame(raf);
				raf = 0;
			}
		};
		// 交给外部复用：指针确认离开画面时，光效要同步收掉，
		// 否则它会一直停在离开时的位置，看起来像卡在边缘
		root.__hsGlowOff = off;

		root.addEventListener('pointermove', (e) => {
			if (e.pointerType && e.pointerType !== 'mouse') return;
			px = e.clientX;
			py = e.clientY;
			if (!tracking) {
				measure();
				const r = root.getBoundingClientRect();
				cx = px - r.left;
				cy = py - r.top;
				tracking = true;
				glow.classList.add('is-on');
			}
			if (!raf) raf = requestAnimationFrame(step);
		}, { passive: true });

		root.addEventListener('pointerleave', off, { passive: true });
	}

	/* 主图就绪后把低清占位淡出。
	   已经命中缓存的图在绑定前就 complete 了，这里要一并处理。 */
	static bindLqip(root) {
		const slides = root.querySelectorAll('.hs-slide');
		for (let i = 0; i < slides.length; i++) {
			const ph = slides[i].querySelector('.hs-lqip');
			if (!ph) continue;
			const img = slides[i].querySelector('.hs-cover');
			if (!img) { ph.classList.add('is-done'); continue; }
			const done = () => ph.classList.add('is-done');
			if (img.complete && img.naturalWidth > 0) done();
			else img.addEventListener('load', done, { once: true });
		}
	}

	/* 预热相邻页：把 loading="lazy" 临时改成 eager，
	   浏览器会立刻按 srcset 选好的那一档去取图，连续快速切换时不会出现空白页 */
	static warmNeighbors(sw) {
		const items = this.renderItems || (this.Alldata && this.Alldata[0] && this.Alldata[0].data) || [];
		const n = items.length;
		if (!n) return;

		const idx = sw.realIndex;
		const offsets = [1, -1, 2, -2];

		for (let k = 0; k < offsets.length; k++) {
			const target = ((idx + offsets[k]) % n + n) % n;
			let el = sw.el.querySelector('.swiper-slide[data-swiper-slide-index="' + target + '"]');
			if (!el) {
				const all = sw.el.querySelectorAll('.swiper-slide');
				el = all[target] || null;
			}
			if (!el) continue;
			const img = el.querySelector('.hs-cover');
			if (img && img.getAttribute('loading') === 'lazy') {
				img.setAttribute('loading', 'eager');
			}
		}

		// 胶片轨道同理：缩略图很小，提前取回来免得滑轨时出现空格子
		const cards = this.root ? this.root.querySelectorAll('.hs-card') : [];
		if (cards.length !== n) return;
		for (let k = 0; k < offsets.length; k++) {
			const target = ((idx + offsets[k]) % n + n) % n;
			const card = cards[target];
			if (!card) continue;
			const thumb = card.querySelector('img');
			if (thumb && thumb.getAttribute('loading') === 'lazy') {
				thumb.setAttribute('loading', 'eager');
			}
		}
	}

	/* 离屏暂停：滚出视口后不再推进自动播放 */
	static observeVisibility(root) {
		if (!('IntersectionObserver' in window)) return;
		this._io && this._io.disconnect();
		this._io = new IntersectionObserver((entries) => {
			const e = entries[0];
			if (!e) return;
			const visible = e.isIntersecting && e.intersectionRatio > 0.15;
			this.setReason('offscreen', !visible);
		}, { threshold: [0, 0.15, 0.5] });
		this._io.observe(root);
	}

	/* ═══════════════════════ 自动播放（自有时钟） ═══════════════════════
	 *
	 * 不再使用 Swiper 的 autoplay 模块。它的状态散在 running / paused / g 三个字段里，
	 * 由 pointerenter、pointerleave、transitionend 三条路径交叉驱动：
	 *   · pointerenter → g = true，同时 pause()
	 *   · pointerleave → g = false，同时 resume()
	 *   · 切页结束的 transitionend → if (!g) resume()
	 * 指针快速掠过画面再甩出窗口时，离开那一下可能不派发，g 就永久停在 true，
	 * transitionend 永远不会 resume，暂停标记又没人清 —— 进度条定住，鼠标怎么移都不动。
	 * 这套状态机在外部无法可靠纠正，所以整个换掉。
	 *
	 * 现在只有一个时钟：
	 *   reasons 为空 → 累计时间、推进进度条，到点就 slideNext()
	 *   reasons 非空 → 时间与进度条一起原地冻结
	 * 进度条和切页动作读的是同一个 elapsed，物理上不可能不同步。
	 */

	static setReason(reason, on) {
		const ap = this.ap;
		if (!ap) return;
		const had = ap.reasons.has(reason);
		if (on === had) return;

		if (on) ap.reasons.add(reason);
		else ap.reasons.delete(reason);

		// 恢复计时时丢掉「上一帧」的时间戳，避免把暂停期间的间隔一次性算进去
		ap.last = 0;

		/* 光效不再跟着暂停状态走。
		   暂停的 hover 原因会被巡检在「静止 3s」「静止贴边」时清掉，
		   而这两种情况指针其实还停在画面上：原先在这里调 hideGlow()，
		   结果是鼠标一停下来光晕就整个消失，看起来就是「光晕没了」。
		   光晕的开关只认真正的指针事件（pointerleave / 离开窗口 / 失焦）。 */

		this.setPausedUI(ap.reasons.size > 0);

		if (reason === 'hover') {
			if (on) this.startHoverTick();
			else if (!ap.reasons.has('hover')) this.stopHoverTick();
		}
	}

	/* 悬停租约。
	   离开事件（pointerleave / pointerout / blur）正常派发时是即时恢复的；
	   这条巡检只在它们全部丢失时兜底，判据是「指针停住 + 最后位置贴着视口边缘」：
	   指针移出窗口必然从边缘离开，而正常悬停不会停在离边 3px 的位置。
	   最后还有 3s 的硬上限，保证任何情况下都不会永久卡住。 */
	static startHoverTick() {
		if (this._hoverTick) return;
		this._hoverTick = setInterval(() => {
			const ap = this.ap;
			if (!ap || !ap.reasons.has('hover')) { this.stopHoverTick(); return; }
			const idle = Date.now() - (this.lastPtrAt || 0);
			if (idle > 600 && this.lastPtrEdge) { this.setReason('hover', false); return; }
			if (idle > 3000) this.setReason('hover', false);
		}, 300);
	}

	static stopHoverTick() {
		if (this._hoverTick) {
			clearInterval(this._hoverTick);
			this._hoverTick = null;
		}
	}

	/* 单一 rAF 时钟。页面不可见或处于暂停态时 elapsed 不前进 */
	static apStart() {
		if (this.reduceMotion) return;
		if (!this.ap) this.ap = { reasons: new Set(), elapsed: 0, last: 0, raf: 0 };
		if (this.ap.raf) return;

		const loop = (ts) => {
			const ap = this.ap;
			if (!ap) return;
			if (!this.hero || this.hero.destroyed) { ap.raf = 0; return; }
			ap.raf = requestAnimationFrame(loop);

			if (document.visibilityState === 'hidden' || ap.reasons.size) {
				ap.last = 0;
				return;
			}

			/* 切页动画期间不计时：进度条停在 0，等新页落定才开始走。
			   否则 700ms 的滑动过程会被算进新一轮，新页刚出现进度条就已经 12%，
			   看起来像「跳了一下」。2s 上限用于兜底 animating 卡死。 */
			if (this.hero.animating) {
				ap.animSince = ap.animSince || ts;
				if (ts - ap.animSince < 2000) {
					ap.elapsed = 0;
					ap.last = 0;
					this.setProgress(0);
					return;
				}
			} else {
				ap.animSince = 0;
			}

			// 单帧上限 120ms：睡眠唤醒、后台节流恢复时不会一次性跳过好几张
			const dt = ap.last ? Math.min(ts - ap.last, 120) : 0;
			ap.last = ts;
			if (!dt) return;

			const delay = this.autoplayDelay;
			ap.elapsed += dt;
			this.setProgress(Math.min(1, ap.elapsed / delay));
			if (ap.elapsed < delay) return;

			ap.elapsed = 0;
			try { this.hero.slideNext(); } catch (e) { /* ignore */ }
		};

		this.ap.raf = requestAnimationFrame(loop);
	}

	static apStop() {
		if (!this.ap) return;
		if (this.ap.raf) cancelAnimationFrame(this.ap.raf);
		this.ap.raf = 0;
		this.ap.last = 0;
	}

	static resetAutoplay() {
		if (!this.ap) this.ap = { reasons: new Set(), elapsed: 0, last: 0, raf: 0 };
		this.ap.reasons.clear();
		this.ap.elapsed = 0;
		this.ap.last = 0;
		this.stopHoverTick();
	}

	/* 进度条：与切页共用同一个 elapsed，写入前比对，省掉多余样式计算 */
	static setProgress(p) {
		const bar = this.root && this.root.querySelector('.hs-progress');
		if (!bar) return;
		const prev = bar.__hsP;
		if (prev !== undefined && Math.abs(p - prev) < 0.002) return;
		bar.__hsP = p;
		bar.style.setProperty('--p', p.toFixed(4));
	}

	static hideGlow() {
		if (this.root && this.root.__hsGlowOff) this.root.__hsGlowOff();
	}

	/* 页面级暂停：视图切走、标签页隐藏、pagehide 都归到 hidden */
	static pause() {
		this.setReason('hidden', true);
	}

	static resume() {
		this.setReason('hidden', false);
	}

	static setPausedUI(on) {
		const bar = this.root && this.root.querySelector('.hs-progress');
		if (bar) bar.classList.toggle('is-paused', on);
	}

	/* ═══════════════════════ 交互（全部委托） ═══════════════════════ */

	static initEvent(root) {
		if (!root || root.__hsBound) return;
		root.__hsBound = true;

		/* 键盘焦点进入即暂停（WCAG 2.2.2：自动播放内容必须可被用户停住）。
		   但只能认「键盘焦点」：点击缩略图卡片、左右箭头同样会产生焦点，
		   若一并算作暂停，用户点完卡片把鼠标移开，焦点还留在卡片上，
		   focusout 不触发 → 自动播放从此再也起不来（进度条定在半路）。
		   鼠标点击产生的焦点在 Chrome 下不匹配 :focus-visible，正好用来区分。 */
		let fv = true;
		try { document.createElement('div').matches(':focus-visible'); } catch (err) { fv = false; }
		const isKeyboardFocus = (el) => {
			if (!fv || !el || !el.matches) return true;   // 不支持时保守处理：一律暂停
			return el.matches(':focus-visible');
		};

		root.addEventListener('focusin', (e) => {
			if (!isKeyboardFocus(e.target)) return;
			this.setReason('focus', true);
		});
		root.addEventListener('focusout', (e) => {
			if (root.contains(e.relatedTarget)) return;
			this.setReason('focus', false);
		});

		/* 悬停 = 暂停。用 root 而不是 .hs-hero：胶片轨道和页码都是 hero 的兄弟节点，
		   只监听 hero 会漏掉「指针停在缩略图上」这种情况。
		   pointerenter 不冒泡，所以只能绑在 root 自身。 */
		root.addEventListener('pointerenter', (e) => {
			if (e.pointerType && e.pointerType !== 'mouse') return;
			this.lastPtrAt = Date.now();
			this.lastPtrEdge = false;   // 指针已经进来了，之前贴边的事实作废
			this.setReason('hover', true);
		}, { passive: true });

		// 在轮播内活动：刷新租约基准，让「移出窗口」的判定有参照点
		root.addEventListener('pointermove', (e) => {
			if (e.pointerType && e.pointerType !== 'mouse') return;
			this.lastPtrAt = Date.now();
			if (this.ap && !this.ap.reasons.has('hover')) this.setReason('hover', true);
		}, { passive: true });

		root.addEventListener('pointerleave', () => this.setReason('hover', false), { passive: true });

		// 播放 / 详情
		root.addEventListener('click', (e) => {
			const btn = e.target.closest && e.target.closest('[data-action]');
			if (!btn) return;
			const id = btn.getAttribute('data-id');
			const item = id && this.itemMap.get(String(id));
			if (!item) return;

			if (btn.getAttribute('data-action') === 'play') {
				e.preventDefault();
				this.play(item);
			} else {
				e.preventDefault();
				try { Emby.Page.showItem(item.Id); } catch (err) { /* ignore */ }
			}
		});

		// 刷新
		const refreshBtn = root.querySelector('.hs-refresh');
		if (refreshBtn) {
			refreshBtn.addEventListener('click', (e) => {
				e.preventDefault();
				this.refresh(root, refreshBtn);
			});
		}

		// 胶片轨道 hover 跳转（桌面端）
		const railEl = root.querySelector('.hs-rail');
		if (railEl) {
			// 点击 / 回车跳转：不依赖 Swiper 内部的 clickedIndex 记账，行为可预期
			const jump = (card) => {
				if (!card) return;
				const idx = Number(card.getAttribute('data-index'));
				if (!Number.isFinite(idx)) return;
				this.goTo(idx);
			};

			railEl.addEventListener('click', (e) => {
				jump(e.target.closest && e.target.closest('.hs-card'));
			});

			railEl.addEventListener('keydown', (e) => {
				const card = e.target.closest && e.target.closest('.hs-card');
				if (!card) return;

				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					e.stopPropagation();
					jump(card);
					return;
				}

				// 方向键在胶片轨道内移动焦点并切换，避免和主轮播的键盘模块重复响应
				if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
					const total = (this.renderItems || []).length;
					if (!total) return;
					e.preventDefault();
					e.stopPropagation();
					const idx = Number(card.getAttribute('data-index'));
					const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + total) % total;
					this.goTo(next);
					const target = railEl.querySelector('.hs-card[data-index="' + next + '"]');
					if (target) target.focus({ preventScroll: true });
				}
			});

			if (window.matchMedia('(hover: hover)').matches) {
				let timer = 0;
				railEl.addEventListener('mouseover', (e) => {
					const card = e.target.closest && e.target.closest('.hs-card');
					if (!card) return;
					clearTimeout(timer);
					const idx = Number(card.getAttribute('data-index'));
					if (!Number.isFinite(idx)) return;
					timer = setTimeout(() => this.goTo(idx), 420);
				}, { passive: true });
				railEl.addEventListener('mouseleave', () => clearTimeout(timer), { passive: true });
			}
		}

		/* 挂载时指针可能已经停在画面上（刷新页面、换一批、直接加载）。
		   此时不会有 pointerenter，补一次判定。
		   如果这个 :hover 是陈旧状态，租约会在 300ms 内把它清掉。 */
		try {
			if (root.matches(':hover')) this.setReason('hover', true);
		} catch (e) { /* ignore */ }
	}

	static goTo(index) {
		if (!this.hero) return;
		if (this.hero.params.loop) this.hero.slideToLoop(index);
		else this.hero.slideTo(index);
	}

	static getPlaybackManager() {
		if (!this._pmPromise) {
			this._pmPromise = Promise.resolve()
				.then(() => require(['playbackManager']))
				.then((mod) => mod[0])
				.catch(() => null);
		}
		return this._pmPromise;
	}

	static play(item) {
		this.getPlaybackManager().then((pm) => {
			if (!pm) {
				try { Emby.Page.showItem(item.Id); } catch (e) { /* ignore */ }
				return;
			}
			const ticks = (item.UserData && item.UserData.PlaybackPositionTicks) || 0;
			pm.play({
				items: [item],
				ids: item.Id,
				serverId: item.ServerId,
				startPositionTicks: ticks
			});
		});
	}

	/* ═══════════════════════ 刷新 ═══════════════════════ */

	static async refresh(root, btn) {
		if (btn.disabled) return;
		btn.disabled = true;
		btn.classList.add('is-spinning');

		try {
			// 清缓存（只清自己的，不扫全库）
			try {
				localStorage.removeItem(this.cacheKey);
				localStorage.removeItem('CACHE|Movies-Date');
			} catch (e) { /* ignore */ }

			this.user = this.readUser();

			// 直接拉新数据，避免 initBanner 内部再取一次
			const data = await this.getLibItems(true);
			const items = (data && data[0] && data[0].data) || [];
			if (!items.length) throw new Error('没有新内容');

			this.Alldata = data;
			this.itemMap = new Map(items.map((it) => [String(it.Id), it]));

			const next = this.buildBanner(data);

			// 交叉淡出：先把旧图淡掉，再换节点，最后淡入
			const fadeMs = this.reduceMotion ? 0 : 260;
			if (fadeMs) {
				root.style.transition = 'opacity ' + fadeMs + 'ms ease-out';
				root.style.opacity = '0';
				await new Promise((r) => setTimeout(r, fadeMs));
			}

			this.destroyCarousel();
			if (root.parentNode) root.parentNode.replaceChild(next, root);

			this.root = next;

			if (fadeMs) {
				next.style.opacity = '0';
				void next.offsetWidth;
				next.style.transition = 'opacity ' + (fadeMs + 120) + 'ms ease-in';
				next.style.opacity = '1';
			}

			this.initSwiper(next);
			this.initEvent(next);

			const newBtn = next.querySelector('.hs-refresh');
			if (newBtn) {
				newBtn.disabled = false;
				newBtn.classList.remove('is-spinning');
			}
		} catch (err) {
			console.warn('[HomeSwiper] 刷新失败：', err && err.message);
			btn.disabled = false;
			btn.classList.remove('is-spinning');
			try { require(['toast'], (toast) => toast('\u5237\u65B0\u5931\u8D25')); } catch (e) { /* ignore */ }
		}
	}

	static destroyCarousel() {
		this._io && this._io.disconnect();
		this._io = null;
		this._ro && this._ro.disconnect();
		this._ro = null;
		this.stopHoverTick();
		this.apStop();
		this.resetAutoplay();
		[this.hero, this.rail].forEach((sw) => {
			try { sw && sw.destroy(true, true); } catch (e) { /* ignore */ }
		});
		this.hero = null;
		this.rail = null;
	}

	/* ═══════════════════════ 工具 ═══════════════════════ */

	static shuffle(array) {
		const out = array.slice();
		for (let i = out.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			const t = out[i];
			out[i] = out[j];
			out[j] = t;
		}
		return out;
	}

	static getRandomArrayElements(arr, count) {
		return this.shuffle(arr).slice(0, count);
	}

	static fadeOut(el, speed, callback) {
		if (!el) { if (typeof callback === 'function') callback(); return; }
		el.style.transition = 'opacity ' + (speed || 300) + 'ms ease';
		el.style.opacity = '0';
		setTimeout(() => { if (typeof callback === 'function') callback(); }, speed || 300);
	}

	static ensureStyles() {
		CommonUtils.loadExtastyle(this.SwiperCss, 'SwiperCss');
		CommonUtils.loadExtastyle(this.customCss, 'customCss');
	}
}

/* --------------------------------------------------------------------------
 * Swiper 11.1.14 (MIT) —— 官方运行时，见 https://swiperjs.com
 * Copyright 2014-2024 Vladimir Kharlampidi / Released under the MIT License
 * ------------------------------------------------------------------------ */
var Swiper=function(){"use strict";function e(e){return null!==e&&"object"==typeof e&&"constructor"in e&&e.constructor===Object}function t(s,a){void 0===s&&(s={}),void 0===a&&(a={}),Object.keys(a).forEach((i=>{void 0===s[i]?s[i]=a[i]:e(a[i])&&e(s[i])&&Object.keys(a[i]).length>0&&t(s[i],a[i])}))}const s={body:{},addEventListener(){},removeEventListener(){},activeElement:{blur(){},nodeName:""},querySelector:()=>null,querySelectorAll:()=>[],getElementById:()=>null,createEvent:()=>({initEvent(){}}),createElement:()=>({children:[],childNodes:[],style:{},setAttribute(){},getElementsByTagName:()=>[]}),createElementNS:()=>({}),importNode:()=>null,location:{hash:"",host:"",hostname:"",href:"",origin:"",pathname:"",protocol:"",search:""}};function a(){const e="undefined"!=typeof document?document:{};return t(e,s),e}const i={document:s,navigator:{userAgent:""},location:{hash:"",host:"",hostname:"",href:"",origin:"",pathname:"",protocol:"",search:""},history:{replaceState(){},pushState(){},go(){},back(){}},CustomEvent:function(){return this},addEventListener(){},removeEventListener(){},getComputedStyle:()=>({getPropertyValue:()=>""}),Image(){},Date(){},screen:{},setTimeout(){},clearTimeout(){},matchMedia:()=>({}),requestAnimationFrame:e=>"undefined"==typeof setTimeout?(e(),null):setTimeout(e,0),cancelAnimationFrame(e){"undefined"!=typeof setTimeout&&clearTimeout(e)}};function r(){const e="undefined"!=typeof window?window:{};return t(e,i),e}function n(e){return void 0===e&&(e=""),e.trim().split(" ").filter((e=>!!e.trim()))}function l(e,t){return void 0===t&&(t=0),setTimeout(e,t)}function o(){return Date.now()}function d(e,t){void 0===t&&(t="x");const s=r();let a,i,n;const l=function(e){const t=r();let s;return t.getComputedStyle&&(s=t.getComputedStyle(e,null)),!s&&e.currentStyle&&(s=e.currentStyle),s||(s=e.style),s}(e);return s.WebKitCSSMatrix?(i=l.transform||l.webkitTransform,i.split(",").length>6&&(i=i.split(", ").map((e=>e.replace(",","."))).join(", ")),n=new s.WebKitCSSMatrix("none"===i?"":i)):(n=l.MozTransform||l.OTransform||l.MsTransform||l.msTransform||l.transform||l.getPropertyValue("transform").replace("translate(","matrix(1, 0, 0, 1,"),a=n.toString().split(",")),"x"===t&&(i=s.WebKitCSSMatrix?n.m41:16===a.length?parseFloat(a[12]):parseFloat(a[4])),"y"===t&&(i=s.WebKitCSSMatrix?n.m42:16===a.length?parseFloat(a[13]):parseFloat(a[5])),i||0}function c(e){return"object"==typeof e&&null!==e&&e.constructor&&"Object"===Object.prototype.toString.call(e).slice(8,-1)}function p(){const e=Object(arguments.length<=0?void 0:arguments[0]),t=["__proto__","constructor","prototype"];for(let a=1;a<arguments.length;a+=1){const i=a<0||arguments.length<=a?void 0:arguments[a];if(null!=i&&(s=i,!("undefined"!=typeof window&&void 0!==window.HTMLElement?s instanceof HTMLElement:s&&(1===s.nodeType||11===s.nodeType)))){const s=Object.keys(Object(i)).filter((e=>t.indexOf(e)<0));for(let t=0,a=s.length;t<a;t+=1){const a=s[t],r=Object.getOwnPropertyDescriptor(i,a);void 0!==r&&r.enumerable&&(c(e[a])&&c(i[a])?i[a].__swiper__?e[a]=i[a]:p(e[a],i[a]):!c(e[a])&&c(i[a])?(e[a]={},i[a].__swiper__?e[a]=i[a]:p(e[a],i[a])):e[a]=i[a])}}}var s;return e}function u(e,t,s){e.style.setProperty(t,s)}function m(e){let{swiper:t,targetPosition:s,side:a}=e;const i=r(),n=-t.translate;let l,o=null;const d=t.params.speed;t.wrapperEl.style.scrollSnapType="none",i.cancelAnimationFrame(t.cssModeFrameID);const c=s>n?"next":"prev",p=(e,t)=>"next"===c&&e>=t||"prev"===c&&e<=t,u=()=>{l=(new Date).getTime(),null===o&&(o=l);const e=Math.max(Math.min((l-o)/d,1),0),r=.5-Math.cos(e*Math.PI)/2;let c=n+r*(s-n);if(p(c,s)&&(c=s),t.wrapperEl.scrollTo({[a]:c}),p(c,s))return t.wrapperEl.style.overflow="hidden",t.wrapperEl.style.scrollSnapType="",setTimeout((()=>{t.wrapperEl.style.overflow="",t.wrapperEl.scrollTo({[a]:c})})),void i.cancelAnimationFrame(t.cssModeFrameID);t.cssModeFrameID=i.requestAnimationFrame(u)};u()}function h(e){return e.querySelector(".swiper-slide-transform")||e.shadowRoot&&e.shadowRoot.querySelector(".swiper-slide-transform")||e}function f(e,t){void 0===t&&(t="");const s=[...e.children];return e instanceof HTMLSlotElement&&s.push(...e.assignedElements()),t?s.filter((e=>e.matches(t))):s}function g(e){try{return void console.warn(e)}catch(e){}}function v(e,t){void 0===t&&(t=[]);const s=document.createElement(e);return s.classList.add(...Array.isArray(t)?t:n(t)),s}function w(e){const t=r(),s=a(),i=e.getBoundingClientRect(),n=s.body,l=e.clientTop||n.clientTop||0,o=e.clientLeft||n.clientLeft||0,d=e===t?t.scrollY:e.scrollTop,c=e===t?t.scrollX:e.scrollLeft;return{top:i.top+d-l,left:i.left+c-o}}function b(e,t){return r().getComputedStyle(e,null).getPropertyValue(t)}function y(e){let t,s=e;if(s){for(t=0;null!==(s=s.previousSibling);)1===s.nodeType&&(t+=1);return t}}function E(e,t){const s=[];let a=e.parentElement;for(;a;)t?a.matches(t)&&s.push(a):s.push(a),a=a.parentElement;return s}function x(e,t){t&&e.addEventListener("transitionend",(function s(a){a.target===e&&(t.call(e,a),e.removeEventListener("transitionend",s))}))}function S(e,t,s){const a=r();return s?e["width"===t?"offsetWidth":"offsetHeight"]+parseFloat(a.getComputedStyle(e,null).getPropertyValue("width"===t?"margin-right":"margin-top"))+parseFloat(a.getComputedStyle(e,null).getPropertyValue("width"===t?"margin-left":"margin-bottom")):e.offsetWidth}function T(e){return(Array.isArray(e)?e:[e]).filter((e=>!!e))}function M(e){return t=>Math.abs(t)>0&&e.browser&&e.browser.need3dFix&&Math.abs(t)%90==0?t+.001:t}let C,P,L;function I(){return C||(C=function(){const e=r(),t=a();return{smoothScroll:t.documentElement&&t.documentElement.style&&"scrollBehavior"in t.documentElement.style,touch:!!("ontouchstart"in e||e.DocumentTouch&&t instanceof e.DocumentTouch)}}()),C}function z(e){return void 0===e&&(e={}),P||(P=function(e){let{userAgent:t}=void 0===e?{}:e;const s=I(),a=r(),i=a.navigator.platform,n=t||a.navigator.userAgent,l={ios:!1,android:!1},o=a.screen.width,d=a.screen.height,c=n.match(/(Android);?[\s\/]+([\d.]+)?/);let p=n.match(/(iPad).*OS\s([\d_]+)/);const u=n.match(/(iPod)(.*OS\s([\d_]+))?/),m=!p&&n.match(/(iPhone\sOS|iOS)\s([\d_]+)/),h="Win32"===i;let f="MacIntel"===i;return!p&&f&&s.touch&&["1024x1366","1366x1024","834x1194","1194x834","834x1112","1112x834","768x1024","1024x768","820x1180","1180x820","810x1080","1080x810"].indexOf(`${o}x${d}`)>=0&&(p=n.match(/(Version)\/([\d.]+)/),p||(p=[0,1,"13_0_0"]),f=!1),c&&!h&&(l.os="android",l.android=!0),(p||m||u)&&(l.os="ios",l.ios=!0),l}(e)),P}function A(){return L||(L=function(){const e=r(),t=z();let s=!1;function a(){const t=e.navigator.userAgent.toLowerCase();return t.indexOf("safari")>=0&&t.indexOf("chrome")<0&&t.indexOf("android")<0}if(a()){const t=String(e.navigator.userAgent);if(t.includes("Version/")){const[e,a]=t.split("Version/")[1].split(" ")[0].split(".").map((e=>Number(e)));s=e<16||16===e&&a<2}}const i=/(iPhone|iPod|iPad).*AppleWebKit(?!.*Safari)/i.test(e.navigator.userAgent),n=a();return{isSafari:s||n,needPerspectiveFix:s,need3dFix:n||i&&t.ios,isWebView:i}}()),L}var $={on(e,t,s){const a=this;if(!a.eventsListeners||a.destroyed)return a;if("function"!=typeof t)return a;const i=s?"unshift":"push";return e.split(" ").forEach((e=>{a.eventsListeners[e]||(a.eventsListeners[e]=[]),a.eventsListeners[e][i](t)})),a},once(e,t,s){const a=this;if(!a.eventsListeners||a.destroyed)return a;if("function"!=typeof t)return a;function i(){a.off(e,i),i.__emitterProxy&&delete i.__emitterProxy;for(var s=arguments.length,r=new Array(s),n=0;n<s;n++)r[n]=arguments[n];t.apply(a,r)}return i.__emitterProxy=t,a.on(e,i,s)},onAny(e,t){const s=this;if(!s.eventsListeners||s.destroyed)return s;if("function"!=typeof e)return s;const a=t?"unshift":"push";return s.eventsAnyListeners.indexOf(e)<0&&s.eventsAnyListeners[a](e),s},offAny(e){const t=this;if(!t.eventsListeners||t.destroyed)return t;if(!t.eventsAnyListeners)return t;const s=t.eventsAnyListeners.indexOf(e);return s>=0&&t.eventsAnyListeners.splice(s,1),t},off(e,t){const s=this;return!s.eventsListeners||s.destroyed?s:s.eventsListeners?(e.split(" ").forEach((e=>{void 0===t?s.eventsListeners[e]=[]:s.eventsListeners[e]&&s.eventsListeners[e].forEach(((a,i)=>{(a===t||a.__emitterProxy&&a.__emitterProxy===t)&&s.eventsListeners[e].splice(i,1)}))})),s):s},emit(){const e=this;if(!e.eventsListeners||e.destroyed)return e;if(!e.eventsListeners)return e;let t,s,a;for(var i=arguments.length,r=new Array(i),n=0;n<i;n++)r[n]=arguments[n];"string"==typeof r[0]||Array.isArray(r[0])?(t=r[0],s=r.slice(1,r.length),a=e):(t=r[0].events,s=r[0].data,a=r[0].context||e),s.unshift(a);return(Array.isArray(t)?t:t.split(" ")).forEach((t=>{e.eventsAnyListeners&&e.eventsAnyListeners.length&&e.eventsAnyListeners.forEach((e=>{e.apply(a,[t,...s])})),e.eventsListeners&&e.eventsListeners[t]&&e.eventsListeners[t].forEach((e=>{e.apply(a,s)}))})),e}};const k=(e,t,s)=>{t&&!e.classList.contains(s)?e.classList.add(s):!t&&e.classList.contains(s)&&e.classList.remove(s)};const O=(e,t,s)=>{t&&!e.classList.contains(s)?e.classList.add(s):!t&&e.classList.contains(s)&&e.classList.remove(s)};const D=(e,t)=>{if(!e||e.destroyed||!e.params)return;const s=t.closest(e.isElement?"swiper-slide":`.${e.params.slideClass}`);if(s){let t=s.querySelector(`.${e.params.lazyPreloaderClass}`);!t&&e.isElement&&(s.shadowRoot?t=s.shadowRoot.querySelector(`.${e.params.lazyPreloaderClass}`):requestAnimationFrame((()=>{s.shadowRoot&&(t=s.shadowRoot.querySelector(`.${e.params.lazyPreloaderClass}`),t&&t.remove())}))),t&&t.remove()}},G=(e,t)=>{if(!e.slides[t])return;const s=e.slides[t].querySelector('[loading="lazy"]');s&&s.removeAttribute("loading")},H=e=>{if(!e||e.destroyed||!e.params)return;let t=e.params.lazyPreloadPrevNext;const s=e.slides.length;if(!s||!t||t<0)return;t=Math.min(t,s);const a="auto"===e.params.slidesPerView?e.slidesPerViewDynamic():Math.ceil(e.params.slidesPerView),i=e.activeIndex;if(e.params.grid&&e.params.grid.rows>1){const s=i,r=[s-t];return r.push(...Array.from({length:t}).map(((e,t)=>s+a+t))),void e.slides.forEach(((t,s)=>{r.includes(t.column)&&G(e,s)}))}const r=i+a-1;if(e.params.rewind||e.params.loop)for(let a=i-t;a<=r+t;a+=1){const t=(a%s+s)%s;(t<i||t>r)&&G(e,t)}else for(let a=Math.max(i-t,0);a<=Math.min(r+t,s-1);a+=1)a!==i&&(a>r||a<i)&&G(e,a)};var B={updateSize:function(){const e=this;let t,s;const a=e.el;t=void 0!==e.params.width&&null!==e.params.width?e.params.width:a.clientWidth,s=void 0!==e.params.height&&null!==e.params.height?e.params.height:a.clientHeight,0===t&&e.isHorizontal()||0===s&&e.isVertical()||(t=t-parseInt(b(a,"padding-left")||0,10)-parseInt(b(a,"padding-right")||0,10),s=s-parseInt(b(a,"padding-top")||0,10)-parseInt(b(a,"padding-bottom")||0,10),Number.isNaN(t)&&(t=0),Number.isNaN(s)&&(s=0),Object.assign(e,{width:t,height:s,size:e.isHorizontal()?t:s}))},updateSlides:function(){const e=this;function t(t,s){return parseFloat(t.getPropertyValue(e.getDirectionLabel(s))||0)}const s=e.params,{wrapperEl:a,slidesEl:i,size:r,rtlTranslate:n,wrongRTL:l}=e,o=e.virtual&&s.virtual.enabled,d=o?e.virtual.slides.length:e.slides.length,c=f(i,`.${e.params.slideClass}, swiper-slide`),p=o?e.virtual.slides.length:c.length;let m=[];const h=[],g=[];let v=s.slidesOffsetBefore;"function"==typeof v&&(v=s.slidesOffsetBefore.call(e));let w=s.slidesOffsetAfter;"function"==typeof w&&(w=s.slidesOffsetAfter.call(e));const y=e.snapGrid.length,E=e.slidesGrid.length;let x=s.spaceBetween,T=-v,M=0,C=0;if(void 0===r)return;"string"==typeof x&&x.indexOf("%")>=0?x=parseFloat(x.replace("%",""))/100*r:"string"==typeof x&&(x=parseFloat(x)),e.virtualSize=-x,c.forEach((e=>{n?e.style.marginLeft="":e.style.marginRight="",e.style.marginBottom="",e.style.marginTop=""})),s.centeredSlides&&s.cssMode&&(u(a,"--swiper-centered-offset-before",""),u(a,"--swiper-centered-offset-after",""));const P=s.grid&&s.grid.rows>1&&e.grid;let L;P?e.grid.initSlides(c):e.grid&&e.grid.unsetSlides();const I="auto"===s.slidesPerView&&s.breakpoints&&Object.keys(s.breakpoints).filter((e=>void 0!==s.breakpoints[e].slidesPerView)).length>0;for(let a=0;a<p;a+=1){let i;if(L=0,c[a]&&(i=c[a]),P&&e.grid.updateSlide(a,i,c),!c[a]||"none"!==b(i,"display")){if("auto"===s.slidesPerView){I&&(c[a].style[e.getDirectionLabel("width")]="");const r=getComputedStyle(i),n=i.style.transform,l=i.style.webkitTransform;if(n&&(i.style.transform="none"),l&&(i.style.webkitTransform="none"),s.roundLengths)L=e.isHorizontal()?S(i,"width",!0):S(i,"height",!0);else{const e=t(r,"width"),s=t(r,"padding-left"),a=t(r,"padding-right"),n=t(r,"margin-left"),l=t(r,"margin-right"),o=r.getPropertyValue("box-sizing");if(o&&"border-box"===o)L=e+n+l;else{const{clientWidth:t,offsetWidth:r}=i;L=e+s+a+n+l+(r-t)}}n&&(i.style.transform=n),l&&(i.style.webkitTransform=l),s.roundLengths&&(L=Math.floor(L))}else L=(r-(s.slidesPerView-1)*x)/s.slidesPerView,s.roundLengths&&(L=Math.floor(L)),c[a]&&(c[a].style[e.getDirectionLabel("width")]=`${L}px`);c[a]&&(c[a].swiperSlideSize=L),g.push(L),s.centeredSlides?(T=T+L/2+M/2+x,0===M&&0!==a&&(T=T-r/2-x),0===a&&(T=T-r/2-x),Math.abs(T)<.001&&(T=0),s.roundLengths&&(T=Math.floor(T)),C%s.slidesPerGroup==0&&m.push(T),h.push(T)):(s.roundLengths&&(T=Math.floor(T)),(C-Math.min(e.params.slidesPerGroupSkip,C))%e.params.slidesPerGroup==0&&m.push(T),h.push(T),T=T+L+x),e.virtualSize+=L+x,M=L,C+=1}}if(e.virtualSize=Math.max(e.virtualSize,r)+w,n&&l&&("slide"===s.effect||"coverflow"===s.effect)&&(a.style.width=`${e.virtualSize+x}px`),s.setWrapperSize&&(a.style[e.getDirectionLabel("width")]=`${e.virtualSize+x}px`),P&&e.grid.updateWrapperSize(L,m),!s.centeredSlides){const t=[];for(let a=0;a<m.length;a+=1){let i=m[a];s.roundLengths&&(i=Math.floor(i)),m[a]<=e.virtualSize-r&&t.push(i)}m=t,Math.floor(e.virtualSize-r)-Math.floor(m[m.length-1])>1&&m.push(e.virtualSize-r)}if(o&&s.loop){const t=g[0]+x;if(s.slidesPerGroup>1){const a=Math.ceil((e.virtual.slidesBefore+e.virtual.slidesAfter)/s.slidesPerGroup),i=t*s.slidesPerGroup;for(let e=0;e<a;e+=1)m.push(m[m.length-1]+i)}for(let a=0;a<e.virtual.slidesBefore+e.virtual.slidesAfter;a+=1)1===s.slidesPerGroup&&m.push(m[m.length-1]+t),h.push(h[h.length-1]+t),e.virtualSize+=t}if(0===m.length&&(m=[0]),0!==x){const t=e.isHorizontal()&&n?"marginLeft":e.getDirectionLabel("marginRight");c.filter(((e,t)=>!(s.cssMode&&!s.loop)||t!==c.length-1)).forEach((e=>{e.style[t]=`${x}px`}))}if(s.centeredSlides&&s.centeredSlidesBounds){let e=0;g.forEach((t=>{e+=t+(x||0)})),e-=x;const t=e>r?e-r:0;m=m.map((e=>e<=0?-v:e>t?t+w:e))}if(s.centerInsufficientSlides){let e=0;g.forEach((t=>{e+=t+(x||0)})),e-=x;const t=(s.slidesOffsetBefore||0)+(s.slidesOffsetAfter||0);if(e+t<r){const s=(r-e-t)/2;m.forEach(((e,t)=>{m[t]=e-s})),h.forEach(((e,t)=>{h[t]=e+s}))}}if(Object.assign(e,{slides:c,snapGrid:m,slidesGrid:h,slidesSizesGrid:g}),s.centeredSlides&&s.cssMode&&!s.centeredSlidesBounds){u(a,"--swiper-centered-offset-before",-m[0]+"px"),u(a,"--swiper-centered-offset-after",e.size/2-g[g.length-1]/2+"px");const t=-e.snapGrid[0],s=-e.slidesGrid[0];e.snapGrid=e.snapGrid.map((e=>e+t)),e.slidesGrid=e.slidesGrid.map((e=>e+s))}if(p!==d&&e.emit("slidesLengthChange"),m.length!==y&&(e.params.watchOverflow&&e.checkOverflow(),e.emit("snapGridLengthChange")),h.length!==E&&e.emit("slidesGridLengthChange"),s.watchSlidesProgress&&e.updateSlidesOffset(),e.emit("slidesUpdated"),!(o||s.cssMode||"slide"!==s.effect&&"fade"!==s.effect)){const t=`${s.containerModifierClass}backface-hidden`,a=e.el.classList.contains(t);p<=s.maxBackfaceHiddenSlides?a||e.el.classList.add(t):a&&e.el.classList.remove(t)}},updateAutoHeight:function(e){const t=this,s=[],a=t.virtual&&t.params.virtual.enabled;let i,r=0;"number"==typeof e?t.setTransition(e):!0===e&&t.setTransition(t.params.speed);const n=e=>a?t.slides[t.getSlideIndexByData(e)]:t.slides[e];if("auto"!==t.params.slidesPerView&&t.params.slidesPerView>1)if(t.params.centeredSlides)(t.visibleSlides||[]).forEach((e=>{s.push(e)}));else for(i=0;i<Math.ceil(t.params.slidesPerView);i+=1){const e=t.activeIndex+i;if(e>t.slides.length&&!a)break;s.push(n(e))}else s.push(n(t.activeIndex));for(i=0;i<s.length;i+=1)if(void 0!==s[i]){const e=s[i].offsetHeight;r=e>r?e:r}(r||0===r)&&(t.wrapperEl.style.height=`${r}px`)},updateSlidesOffset:function(){const e=this,t=e.slides,s=e.isElement?e.isHorizontal()?e.wrapperEl.offsetLeft:e.wrapperEl.offsetTop:0;for(let a=0;a<t.length;a+=1)t[a].swiperSlideOffset=(e.isHorizontal()?t[a].offsetLeft:t[a].offsetTop)-s-e.cssOverflowAdjustment()},updateSlidesProgress:function(e){void 0===e&&(e=this&&this.translate||0);const t=this,s=t.params,{slides:a,rtlTranslate:i,snapGrid:r}=t;if(0===a.length)return;void 0===a[0].swiperSlideOffset&&t.updateSlidesOffset();let n=-e;i&&(n=e),t.visibleSlidesIndexes=[],t.visibleSlides=[];let l=s.spaceBetween;"string"==typeof l&&l.indexOf("%")>=0?l=parseFloat(l.replace("%",""))/100*t.size:"string"==typeof l&&(l=parseFloat(l));for(let e=0;e<a.length;e+=1){const o=a[e];let d=o.swiperSlideOffset;s.cssMode&&s.centeredSlides&&(d-=a[0].swiperSlideOffset);const c=(n+(s.centeredSlides?t.minTranslate():0)-d)/(o.swiperSlideSize+l),p=(n-r[0]+(s.centeredSlides?t.minTranslate():0)-d)/(o.swiperSlideSize+l),u=-(n-d),m=u+t.slidesSizesGrid[e],h=u>=0&&u<=t.size-t.slidesSizesGrid[e],f=u>=0&&u<t.size-1||m>1&&m<=t.size||u<=0&&m>=t.size;f&&(t.visibleSlides.push(o),t.visibleSlidesIndexes.push(e)),k(o,f,s.slideVisibleClass),k(o,h,s.slideFullyVisibleClass),o.progress=i?-c:c,o.originalProgress=i?-p:p}},updateProgress:function(e){const t=this;if(void 0===e){const s=t.rtlTranslate?-1:1;e=t&&t.translate&&t.translate*s||0}const s=t.params,a=t.maxTranslate()-t.minTranslate();let{progress:i,isBeginning:r,isEnd:n,progressLoop:l}=t;const o=r,d=n;if(0===a)i=0,r=!0,n=!0;else{i=(e-t.minTranslate())/a;const s=Math.abs(e-t.minTranslate())<1,l=Math.abs(e-t.maxTranslate())<1;r=s||i<=0,n=l||i>=1,s&&(i=0),l&&(i=1)}if(s.loop){const s=t.getSlideIndexByData(0),a=t.getSlideIndexByData(t.slides.length-1),i=t.slidesGrid[s],r=t.slidesGrid[a],n=t.slidesGrid[t.slidesGrid.length-1],o=Math.abs(e);l=o>=i?(o-i)/n:(o+n-r)/n,l>1&&(l-=1)}Object.assign(t,{progress:i,progressLoop:l,isBeginning:r,isEnd:n}),(s.watchSlidesProgress||s.centeredSlides&&s.autoHeight)&&t.updateSlidesProgress(e),r&&!o&&t.emit("reachBeginning toEdge"),n&&!d&&t.emit("reachEnd toEdge"),(o&&!r||d&&!n)&&t.emit("fromEdge"),t.emit("progress",i)},updateSlidesClasses:function(){const e=this,{slides:t,params:s,slidesEl:a,activeIndex:i}=e,r=e.virtual&&s.virtual.enabled,n=e.grid&&s.grid&&s.grid.rows>1,l=e=>f(a,`.${s.slideClass}${e}, swiper-slide${e}`)[0];let o,d,c;if(r)if(s.loop){let t=i-e.virtual.slidesBefore;t<0&&(t=e.virtual.slides.length+t),t>=e.virtual.slides.length&&(t-=e.virtual.slides.length),o=l(`[data-swiper-slide-index="${t}"]`)}else o=l(`[data-swiper-slide-index="${i}"]`);else n?(o=t.filter((e=>e.column===i))[0],c=t.filter((e=>e.column===i+1))[0],d=t.filter((e=>e.column===i-1))[0]):o=t[i];o&&(n||(c=function(e,t){const s=[];for(;e.nextElementSibling;){const a=e.nextElementSibling;t?a.matches(t)&&s.push(a):s.push(a),e=a}return s}(o,`.${s.slideClass}, swiper-slide`)[0],s.loop&&!c&&(c=t[0]),d=function(e,t){const s=[];for(;e.previousElementSibling;){const a=e.previousElementSibling;t?a.matches(t)&&s.push(a):s.push(a),e=a}return s}(o,`.${s.slideClass}, swiper-slide`)[0],s.loop&&0===!d&&(d=t[t.length-1]))),t.forEach((e=>{O(e,e===o,s.slideActiveClass),O(e,e===c,s.slideNextClass),O(e,e===d,s.slidePrevClass)})),e.emitSlidesClasses()},updateActiveIndex:function(e){const t=this,s=t.rtlTranslate?t.translate:-t.translate,{snapGrid:a,params:i,activeIndex:r,realIndex:n,snapIndex:l}=t;let o,d=e;const c=e=>{let s=e-t.virtual.slidesBefore;return s<0&&(s=t.virtual.slides.length+s),s>=t.virtual.slides.length&&(s-=t.virtual.slides.length),s};if(void 0===d&&(d=function(e){const{slidesGrid:t,params:s}=e,a=e.rtlTranslate?e.translate:-e.translate;let i;for(let e=0;e<t.length;e+=1)void 0!==t[e+1]?a>=t[e]&&a<t[e+1]-(t[e+1]-t[e])/2?i=e:a>=t[e]&&a<t[e+1]&&(i=e+1):a>=t[e]&&(i=e);return s.normalizeSlideIndex&&(i<0||void 0===i)&&(i=0),i}(t)),a.indexOf(s)>=0)o=a.indexOf(s);else{const e=Math.min(i.slidesPerGroupSkip,d);o=e+Math.floor((d-e)/i.slidesPerGroup)}if(o>=a.length&&(o=a.length-1),d===r&&!t.params.loop)return void(o!==l&&(t.snapIndex=o,t.emit("snapIndexChange")));if(d===r&&t.params.loop&&t.virtual&&t.params.virtual.enabled)return void(t.realIndex=c(d));const p=t.grid&&i.grid&&i.grid.rows>1;let u;if(t.virtual&&i.virtual.enabled&&i.loop)u=c(d);else if(p){const e=t.slides.filter((e=>e.column===d))[0];let s=parseInt(e.getAttribute("data-swiper-slide-index"),10);Number.isNaN(s)&&(s=Math.max(t.slides.indexOf(e),0)),u=Math.floor(s/i.grid.rows)}else if(t.slides[d]){const e=t.slides[d].getAttribute("data-swiper-slide-index");u=e?parseInt(e,10):d}else u=d;Object.assign(t,{previousSnapIndex:l,snapIndex:o,previousRealIndex:n,realIndex:u,previousIndex:r,activeIndex:d}),t.initialized&&H(t),t.emit("activeIndexChange"),t.emit("snapIndexChange"),(t.initialized||t.params.runCallbacksOnInit)&&(n!==u&&t.emit("realIndexChange"),t.emit("slideChange"))},updateClickedSlide:function(e,t){const s=this,a=s.params;let i=e.closest(`.${a.slideClass}, swiper-slide`);!i&&s.isElement&&t&&t.length>1&&t.includes(e)&&[...t.slice(t.indexOf(e)+1,t.length)].forEach((e=>{!i&&e.matches&&e.matches(`.${a.slideClass}, swiper-slide`)&&(i=e)}));let r,n=!1;if(i)for(let e=0;e<s.slides.length;e+=1)if(s.slides[e]===i){n=!0,r=e;break}if(!i||!n)return s.clickedSlide=void 0,void(s.clickedIndex=void 0);s.clickedSlide=i,s.virtual&&s.params.virtual.enabled?s.clickedIndex=parseInt(i.getAttribute("data-swiper-slide-index"),10):s.clickedIndex=r,a.slideToClickedSlide&&void 0!==s.clickedIndex&&s.clickedIndex!==s.activeIndex&&s.slideToClickedSlide()}};var N={getTranslate:function(e){void 0===e&&(e=this.isHorizontal()?"x":"y");const{params:t,rtlTranslate:s,translate:a,wrapperEl:i}=this;if(t.virtualTranslate)return s?-a:a;if(t.cssMode)return a;let r=d(i,e);return r+=this.cssOverflowAdjustment(),s&&(r=-r),r||0},setTranslate:function(e,t){const s=this,{rtlTranslate:a,params:i,wrapperEl:r,progress:n}=s;let l,o=0,d=0;s.isHorizontal()?o=a?-e:e:d=e,i.roundLengths&&(o=Math.floor(o),d=Math.floor(d)),s.previousTranslate=s.translate,s.translate=s.isHorizontal()?o:d,i.cssMode?r[s.isHorizontal()?"scrollLeft":"scrollTop"]=s.isHorizontal()?-o:-d:i.virtualTranslate||(s.isHorizontal()?o-=s.cssOverflowAdjustment():d-=s.cssOverflowAdjustment(),r.style.transform=`translate3d(${o}px, ${d}px, 0px)`);const c=s.maxTranslate()-s.minTranslate();l=0===c?0:(e-s.minTranslate())/c,l!==n&&s.updateProgress(e),s.emit("setTranslate",s.translate,t)},minTranslate:function(){return-this.snapGrid[0]},maxTranslate:function(){return-this.snapGrid[this.snapGrid.length-1]},translateTo:function(e,t,s,a,i){void 0===e&&(e=0),void 0===t&&(t=this.params.speed),void 0===s&&(s=!0),void 0===a&&(a=!0);const r=this,{params:n,wrapperEl:l}=r;if(r.animating&&n.preventInteractionOnTransition)return!1;const o=r.minTranslate(),d=r.maxTranslate();let c;if(c=a&&e>o?o:a&&e<d?d:e,r.updateProgress(c),n.cssMode){const e=r.isHorizontal();if(0===t)l[e?"scrollLeft":"scrollTop"]=-c;else{if(!r.support.smoothScroll)return m({swiper:r,targetPosition:-c,side:e?"left":"top"}),!0;l.scrollTo({[e?"left":"top"]:-c,behavior:"smooth"})}return!0}return 0===t?(r.setTransition(0),r.setTranslate(c),s&&(r.emit("beforeTransitionStart",t,i),r.emit("transitionEnd"))):(r.setTransition(t),r.setTranslate(c),s&&(r.emit("beforeTransitionStart",t,i),r.emit("transitionStart")),r.animating||(r.animating=!0,r.onTranslateToWrapperTransitionEnd||(r.onTranslateToWrapperTransitionEnd=function(e){r&&!r.destroyed&&e.target===this&&(r.wrapperEl.removeEventListener("transitionend",r.onTranslateToWrapperTransitionEnd),r.onTranslateToWrapperTransitionEnd=null,delete r.onTranslateToWrapperTransitionEnd,r.animating=!1,s&&r.emit("transitionEnd"))}),r.wrapperEl.addEventListener("transitionend",r.onTranslateToWrapperTransitionEnd))),!0}};function X(e){let{swiper:t,runCallbacks:s,direction:a,step:i}=e;const{activeIndex:r,previousIndex:n}=t;let l=a;if(l||(l=r>n?"next":r<n?"prev":"reset"),t.emit(`transition${i}`),s&&r!==n){if("reset"===l)return void t.emit(`slideResetTransition${i}`);t.emit(`slideChangeTransition${i}`),"next"===l?t.emit(`slideNextTransition${i}`):t.emit(`slidePrevTransition${i}`)}}var Y={slideTo:function(e,t,s,a,i){void 0===e&&(e=0),void 0===s&&(s=!0),"string"==typeof e&&(e=parseInt(e,10));const r=this;let n=e;n<0&&(n=0);const{params:l,snapGrid:o,slidesGrid:d,previousIndex:c,activeIndex:p,rtlTranslate:u,wrapperEl:h,enabled:f}=r;if(!f&&!a&&!i||r.destroyed||r.animating&&l.preventInteractionOnTransition)return!1;void 0===t&&(t=r.params.speed);const g=Math.min(r.params.slidesPerGroupSkip,n);let v=g+Math.floor((n-g)/r.params.slidesPerGroup);v>=o.length&&(v=o.length-1);const w=-o[v];if(l.normalizeSlideIndex)for(let e=0;e<d.length;e+=1){const t=-Math.floor(100*w),s=Math.floor(100*d[e]),a=Math.floor(100*d[e+1]);void 0!==d[e+1]?t>=s&&t<a-(a-s)/2?n=e:t>=s&&t<a&&(n=e+1):t>=s&&(n=e)}if(r.initialized&&n!==p){if(!r.allowSlideNext&&(u?w>r.translate&&w>r.minTranslate():w<r.translate&&w<r.minTranslate()))return!1;if(!r.allowSlidePrev&&w>r.translate&&w>r.maxTranslate()&&(p||0)!==n)return!1}let b;n!==(c||0)&&s&&r.emit("beforeSlideChangeStart"),r.updateProgress(w),b=n>p?"next":n<p?"prev":"reset";const y=r.virtual&&r.params.virtual.enabled;if(!(y&&i)&&(u&&-w===r.translate||!u&&w===r.translate))return r.updateActiveIndex(n),l.autoHeight&&r.updateAutoHeight(),r.updateSlidesClasses(),"slide"!==l.effect&&r.setTranslate(w),"reset"!==b&&(r.transitionStart(s,b),r.transitionEnd(s,b)),!1;if(l.cssMode){const e=r.isHorizontal(),s=u?w:-w;if(0===t)y&&(r.wrapperEl.style.scrollSnapType="none",r._immediateVirtual=!0),y&&!r._cssModeVirtualInitialSet&&r.params.initialSlide>0?(r._cssModeVirtualInitialSet=!0,requestAnimationFrame((()=>{h[e?"scrollLeft":"scrollTop"]=s}))):h[e?"scrollLeft":"scrollTop"]=s,y&&requestAnimationFrame((()=>{r.wrapperEl.style.scrollSnapType="",r._immediateVirtual=!1}));else{if(!r.support.smoothScroll)return m({swiper:r,targetPosition:s,side:e?"left":"top"}),!0;h.scrollTo({[e?"left":"top"]:s,behavior:"smooth"})}return!0}return r.setTransition(t),r.setTranslate(w),r.updateActiveIndex(n),r.updateSlidesClasses(),r.emit("beforeTransitionStart",t,a),r.transitionStart(s,b),0===t?r.transitionEnd(s,b):r.animating||(r.animating=!0,r.onSlideToWrapperTransitionEnd||(r.onSlideToWrapperTransitionEnd=function(e){r&&!r.destroyed&&e.target===this&&(r.wrapperEl.removeEventListener("transitionend",r.onSlideToWrapperTransitionEnd),r.onSlideToWrapperTransitionEnd=null,delete r.onSlideToWrapperTransitionEnd,r.transitionEnd(s,b))}),r.wrapperEl.addEventListener("transitionend",r.onSlideToWrapperTransitionEnd)),!0},slideToLoop:function(e,t,s,a){if(void 0===e&&(e=0),void 0===s&&(s=!0),"string"==typeof e){e=parseInt(e,10)}const i=this;if(i.destroyed)return;void 0===t&&(t=i.params.speed);const r=i.grid&&i.params.grid&&i.params.grid.rows>1;let n=e;if(i.params.loop)if(i.virtual&&i.params.virtual.enabled)n+=i.virtual.slidesBefore;else{let e;if(r){const t=n*i.params.grid.rows;e=i.slides.filter((e=>1*e.getAttribute("data-swiper-slide-index")===t))[0].column}else e=i.getSlideIndexByData(n);const t=r?Math.ceil(i.slides.length/i.params.grid.rows):i.slides.length,{centeredSlides:s}=i.params;let l=i.params.slidesPerView;"auto"===l?l=i.slidesPerViewDynamic():(l=Math.ceil(parseFloat(i.params.slidesPerView,10)),s&&l%2==0&&(l+=1));let o=t-e<l;if(s&&(o=o||e<Math.ceil(l/2)),a&&s&&"auto"!==i.params.slidesPerView&&!r&&(o=!1),o){const a=s?e<i.activeIndex?"prev":"next":e-i.activeIndex-1<i.params.slidesPerView?"next":"prev";i.loopFix({direction:a,slideTo:!0,activeSlideIndex:"next"===a?e+1:e-t+1,slideRealIndex:"next"===a?i.realIndex:void 0})}if(r){const e=n*i.params.grid.rows;n=i.slides.filter((t=>1*t.getAttribute("data-swiper-slide-index")===e))[0].column}else n=i.getSlideIndexByData(n)}return requestAnimationFrame((()=>{i.slideTo(n,t,s,a)})),i},slideNext:function(e,t,s){void 0===t&&(t=!0);const a=this,{enabled:i,params:r,animating:n}=a;if(!i||a.destroyed)return a;void 0===e&&(e=a.params.speed);let l=r.slidesPerGroup;"auto"===r.slidesPerView&&1===r.slidesPerGroup&&r.slidesPerGroupAuto&&(l=Math.max(a.slidesPerViewDynamic("current",!0),1));const o=a.activeIndex<r.slidesPerGroupSkip?1:l,d=a.virtual&&r.virtual.enabled;if(r.loop){if(n&&!d&&r.loopPreventsSliding)return!1;if(a.loopFix({direction:"next"}),a._clientLeft=a.wrapperEl.clientLeft,a.activeIndex===a.slides.length-1&&r.cssMode)return requestAnimationFrame((()=>{a.slideTo(a.activeIndex+o,e,t,s)})),!0}return r.rewind&&a.isEnd?a.slideTo(0,e,t,s):a.slideTo(a.activeIndex+o,e,t,s)},slidePrev:function(e,t,s){void 0===t&&(t=!0);const a=this,{params:i,snapGrid:r,slidesGrid:n,rtlTranslate:l,enabled:o,animating:d}=a;if(!o||a.destroyed)return a;void 0===e&&(e=a.params.speed);const c=a.virtual&&i.virtual.enabled;if(i.loop){if(d&&!c&&i.loopPreventsSliding)return!1;a.loopFix({direction:"prev"}),a._clientLeft=a.wrapperEl.clientLeft}function p(e){return e<0?-Math.floor(Math.abs(e)):Math.floor(e)}const u=p(l?a.translate:-a.translate),m=r.map((e=>p(e)));let h=r[m.indexOf(u)-1];if(void 0===h&&i.cssMode){let e;r.forEach(((t,s)=>{u>=t&&(e=s)})),void 0!==e&&(h=r[e>0?e-1:e])}let f=0;if(void 0!==h&&(f=n.indexOf(h),f<0&&(f=a.activeIndex-1),"auto"===i.slidesPerView&&1===i.slidesPerGroup&&i.slidesPerGroupAuto&&(f=f-a.slidesPerViewDynamic("previous",!0)+1,f=Math.max(f,0))),i.rewind&&a.isBeginning){const i=a.params.virtual&&a.params.virtual.enabled&&a.virtual?a.virtual.slides.length-1:a.slides.length-1;return a.slideTo(i,e,t,s)}return i.loop&&0===a.activeIndex&&i.cssMode?(requestAnimationFrame((()=>{a.slideTo(f,e,t,s)})),!0):a.slideTo(f,e,t,s)},slideReset:function(e,t,s){void 0===t&&(t=!0);const a=this;if(!a.destroyed)return void 0===e&&(e=a.params.speed),a.slideTo(a.activeIndex,e,t,s)},slideToClosest:function(e,t,s,a){void 0===t&&(t=!0),void 0===a&&(a=.5);const i=this;if(i.destroyed)return;void 0===e&&(e=i.params.speed);let r=i.activeIndex;const n=Math.min(i.params.slidesPerGroupSkip,r),l=n+Math.floor((r-n)/i.params.slidesPerGroup),o=i.rtlTranslate?i.translate:-i.translate;if(o>=i.snapGrid[l]){const e=i.snapGrid[l];o-e>(i.snapGrid[l+1]-e)*a&&(r+=i.params.slidesPerGroup)}else{const e=i.snapGrid[l-1];o-e<=(i.snapGrid[l]-e)*a&&(r-=i.params.slidesPerGroup)}return r=Math.max(r,0),r=Math.min(r,i.slidesGrid.length-1),i.slideTo(r,e,t,s)},slideToClickedSlide:function(){const e=this;if(e.destroyed)return;const{params:t,slidesEl:s}=e,a="auto"===t.slidesPerView?e.slidesPerViewDynamic():t.slidesPerView;let i,r=e.clickedIndex;const n=e.isElement?"swiper-slide":`.${t.slideClass}`;if(t.loop){if(e.animating)return;i=parseInt(e.clickedSlide.getAttribute("data-swiper-slide-index"),10),t.centeredSlides?r<e.loopedSlides-a/2||r>e.slides.length-e.loopedSlides+a/2?(e.loopFix(),r=e.getSlideIndex(f(s,`${n}[data-swiper-slide-index="${i}"]`)[0]),l((()=>{e.slideTo(r)}))):e.slideTo(r):r>e.slides.length-a?(e.loopFix(),r=e.getSlideIndex(f(s,`${n}[data-swiper-slide-index="${i}"]`)[0]),l((()=>{e.slideTo(r)}))):e.slideTo(r)}else e.slideTo(r)}};var R={loopCreate:function(e){const t=this,{params:s,slidesEl:a}=t;if(!s.loop||t.virtual&&t.params.virtual.enabled)return;const i=()=>{f(a,`.${s.slideClass}, swiper-slide`).forEach(((e,t)=>{e.setAttribute("data-swiper-slide-index",t)}))},r=t.grid&&s.grid&&s.grid.rows>1,n=s.slidesPerGroup*(r?s.grid.rows:1),l=t.slides.length%n!=0,o=r&&t.slides.length%s.grid.rows!=0,d=e=>{for(let a=0;a<e;a+=1){const e=t.isElement?v("swiper-slide",[s.slideBlankClass]):v("div",[s.slideClass,s.slideBlankClass]);t.slidesEl.append(e)}};if(l){if(s.loopAddBlankSlides){d(n-t.slides.length%n),t.recalcSlides(),t.updateSlides()}else g("Swiper Loop Warning: The number of slides is not even to slidesPerGroup, loop mode may not function properly. You need to add more slides (or make duplicates, or empty slides)");i()}else if(o){if(s.loopAddBlankSlides){d(s.grid.rows-t.slides.length%s.grid.rows),t.recalcSlides(),t.updateSlides()}else g("Swiper Loop Warning: The number of slides is not even to grid.rows, loop mode may not function properly. You need to add more slides (or make duplicates, or empty slides)");i()}else i();t.loopFix({slideRealIndex:e,direction:s.centeredSlides?void 0:"next"})},loopFix:function(e){let{slideRealIndex:t,slideTo:s=!0,direction:a,setTranslate:i,activeSlideIndex:r,byController:n,byMousewheel:l}=void 0===e?{}:e;const o=this;if(!o.params.loop)return;o.emit("beforeLoopFix");const{slides:d,allowSlidePrev:c,allowSlideNext:p,slidesEl:u,params:m}=o,{centeredSlides:h}=m;if(o.allowSlidePrev=!0,o.allowSlideNext=!0,o.virtual&&m.virtual.enabled)return s&&(m.centeredSlides||0!==o.snapIndex?m.centeredSlides&&o.snapIndex<m.slidesPerView?o.slideTo(o.virtual.slides.length+o.snapIndex,0,!1,!0):o.snapIndex===o.snapGrid.length-1&&o.slideTo(o.virtual.slidesBefore,0,!1,!0):o.slideTo(o.virtual.slides.length,0,!1,!0)),o.allowSlidePrev=c,o.allowSlideNext=p,void o.emit("loopFix");let f=m.slidesPerView;"auto"===f?f=o.slidesPerViewDynamic():(f=Math.ceil(parseFloat(m.slidesPerView,10)),h&&f%2==0&&(f+=1));const v=m.slidesPerGroupAuto?f:m.slidesPerGroup;let w=v;w%v!=0&&(w+=v-w%v),w+=m.loopAdditionalSlides,o.loopedSlides=w;const b=o.grid&&m.grid&&m.grid.rows>1;d.length<f+w?g("Swiper Loop Warning: The number of slides is not enough for loop mode, it will be disabled and not function properly. You need to add more slides (or make duplicates) or lower the values of slidesPerView and slidesPerGroup parameters"):b&&"row"===m.grid.fill&&g("Swiper Loop Warning: Loop mode is not compatible with grid.fill = `row`");const y=[],E=[];let x=o.activeIndex;void 0===r?r=o.getSlideIndex(d.filter((e=>e.classList.contains(m.slideActiveClass)))[0]):x=r;const S="next"===a||!a,T="prev"===a||!a;let M=0,C=0;const P=b?Math.ceil(d.length/m.grid.rows):d.length,L=(b?d[r].column:r)+(h&&void 0===i?-f/2+.5:0);if(L<w){M=Math.max(w-L,v);for(let e=0;e<w-L;e+=1){const t=e-Math.floor(e/P)*P;if(b){const e=P-t-1;for(let t=d.length-1;t>=0;t-=1)d[t].column===e&&y.push(t)}else y.push(P-t-1)}}else if(L+f>P-w){C=Math.max(L-(P-2*w),v);for(let e=0;e<C;e+=1){const t=e-Math.floor(e/P)*P;b?d.forEach(((e,s)=>{e.column===t&&E.push(s)})):E.push(t)}}if(o.__preventObserver__=!0,requestAnimationFrame((()=>{o.__preventObserver__=!1})),T&&y.forEach((e=>{d[e].swiperLoopMoveDOM=!0,u.prepend(d[e]),d[e].swiperLoopMoveDOM=!1})),S&&E.forEach((e=>{d[e].swiperLoopMoveDOM=!0,u.append(d[e]),d[e].swiperLoopMoveDOM=!1})),o.recalcSlides(),"auto"===m.slidesPerView?o.updateSlides():b&&(y.length>0&&T||E.length>0&&S)&&o.slides.forEach(((e,t)=>{o.grid.updateSlide(t,e,o.slides)})),m.watchSlidesProgress&&o.updateSlidesOffset(),s)if(y.length>0&&T){if(void 0===t){const e=o.slidesGrid[x],t=o.slidesGrid[x+M]-e;l?o.setTranslate(o.translate-t):(o.slideTo(x+Math.ceil(M),0,!1,!0),i&&(o.touchEventsData.startTranslate=o.touchEventsData.startTranslate-t,o.touchEventsData.currentTranslate=o.touchEventsData.currentTranslate-t))}else if(i){const e=b?y.length/m.grid.rows:y.length;o.slideTo(o.activeIndex+e,0,!1,!0),o.touchEventsData.currentTranslate=o.translate}}else if(E.length>0&&S)if(void 0===t){const e=o.slidesGrid[x],t=o.slidesGrid[x-C]-e;l?o.setTranslate(o.translate-t):(o.slideTo(x-C,0,!1,!0),i&&(o.touchEventsData.startTranslate=o.touchEventsData.startTranslate-t,o.touchEventsData.currentTranslate=o.touchEventsData.currentTranslate-t))}else{const e=b?E.length/m.grid.rows:E.length;o.slideTo(o.activeIndex-e,0,!1,!0)}if(o.allowSlidePrev=c,o.allowSlideNext=p,o.controller&&o.controller.control&&!n){const e={slideRealIndex:t,direction:a,setTranslate:i,activeSlideIndex:r,byController:!0};Array.isArray(o.controller.control)?o.controller.control.forEach((t=>{!t.destroyed&&t.params.loop&&t.loopFix({...e,slideTo:t.params.slidesPerView===m.slidesPerView&&s})})):o.controller.control instanceof o.constructor&&o.controller.control.params.loop&&o.controller.control.loopFix({...e,slideTo:o.controller.control.params.slidesPerView===m.slidesPerView&&s})}o.emit("loopFix")},loopDestroy:function(){const e=this,{params:t,slidesEl:s}=e;if(!t.loop||e.virtual&&e.params.virtual.enabled)return;e.recalcSlides();const a=[];e.slides.forEach((e=>{const t=void 0===e.swiperSlideIndex?1*e.getAttribute("data-swiper-slide-index"):e.swiperSlideIndex;a[t]=e})),e.slides.forEach((e=>{e.removeAttribute("data-swiper-slide-index")})),a.forEach((e=>{s.append(e)})),e.recalcSlides(),e.slideTo(e.realIndex,0)}};function q(e,t,s){const a=r(),{params:i}=e,n=i.edgeSwipeDetection,l=i.edgeSwipeThreshold;return!n||!(s<=l||s>=a.innerWidth-l)||"prevent"===n&&(t.preventDefault(),!0)}function F(e){const t=this,s=a();let i=e;i.originalEvent&&(i=i.originalEvent);const n=t.touchEventsData;if("pointerdown"===i.type){if(null!==n.pointerId&&n.pointerId!==i.pointerId)return;n.pointerId=i.pointerId}else"touchstart"===i.type&&1===i.targetTouches.length&&(n.touchId=i.targetTouches[0].identifier);if("touchstart"===i.type)return void q(t,i,i.targetTouches[0].pageX);const{params:l,touches:d,enabled:c}=t;if(!c)return;if(!l.simulateTouch&&"mouse"===i.pointerType)return;if(t.animating&&l.preventInteractionOnTransition)return;!t.animating&&l.cssMode&&l.loop&&t.loopFix();let p=i.target;if("wrapper"===l.touchEventsTarget&&!function(e,t){const s=t.contains(e);if(!s&&t instanceof HTMLSlotElement)return[...t.assignedElements()].includes(e);return s}(p,t.wrapperEl))return;if("which"in i&&3===i.which)return;if("button"in i&&i.button>0)return;if(n.isTouched&&n.isMoved)return;const u=!!l.noSwipingClass&&""!==l.noSwipingClass,m=i.composedPath?i.composedPath():i.path;u&&i.target&&i.target.shadowRoot&&m&&(p=m[0]);const h=l.noSwipingSelector?l.noSwipingSelector:`.${l.noSwipingClass}`,f=!(!i.target||!i.target.shadowRoot);if(l.noSwiping&&(f?function(e,t){return void 0===t&&(t=this),function t(s){if(!s||s===a()||s===r())return null;s.assignedSlot&&(s=s.assignedSlot);const i=s.closest(e);return i||s.getRootNode?i||t(s.getRootNode().host):null}(t)}(h,p):p.closest(h)))return void(t.allowClick=!0);if(l.swipeHandler&&!p.closest(l.swipeHandler))return;d.currentX=i.pageX,d.currentY=i.pageY;const g=d.currentX,v=d.currentY;if(!q(t,i,g))return;Object.assign(n,{isTouched:!0,isMoved:!1,allowTouchCallbacks:!0,isScrolling:void 0,startMoving:void 0}),d.startX=g,d.startY=v,n.touchStartTime=o(),t.allowClick=!0,t.updateSize(),t.swipeDirection=void 0,l.threshold>0&&(n.allowThresholdMove=!1);let w=!0;p.matches(n.focusableElements)&&(w=!1,"SELECT"===p.nodeName&&(n.isTouched=!1)),s.activeElement&&s.activeElement.matches(n.focusableElements)&&s.activeElement!==p&&("mouse"===i.pointerType||"mouse"!==i.pointerType&&!p.matches(n.focusableElements))&&s.activeElement.blur();const b=w&&t.allowTouchMove&&l.touchStartPreventDefault;!l.touchStartForcePreventDefault&&!b||p.isContentEditable||i.preventDefault(),l.freeMode&&l.freeMode.enabled&&t.freeMode&&t.animating&&!l.cssMode&&t.freeMode.onTouchStart(),t.emit("touchStart",i)}function V(e){const t=a(),s=this,i=s.touchEventsData,{params:r,touches:n,rtlTranslate:l,enabled:d}=s;if(!d)return;if(!r.simulateTouch&&"mouse"===e.pointerType)return;let c,p=e;if(p.originalEvent&&(p=p.originalEvent),"pointermove"===p.type){if(null!==i.touchId)return;if(p.pointerId!==i.pointerId)return}if("touchmove"===p.type){if(c=[...p.changedTouches].filter((e=>e.identifier===i.touchId))[0],!c||c.identifier!==i.touchId)return}else c=p;if(!i.isTouched)return void(i.startMoving&&i.isScrolling&&s.emit("touchMoveOpposite",p));const u=c.pageX,m=c.pageY;if(p.preventedByNestedSwiper)return n.startX=u,void(n.startY=m);if(!s.allowTouchMove)return p.target.matches(i.focusableElements)||(s.allowClick=!1),void(i.isTouched&&(Object.assign(n,{startX:u,startY:m,currentX:u,currentY:m}),i.touchStartTime=o()));if(r.touchReleaseOnEdges&&!r.loop)if(s.isVertical()){if(m<n.startY&&s.translate<=s.maxTranslate()||m>n.startY&&s.translate>=s.minTranslate())return i.isTouched=!1,void(i.isMoved=!1)}else if(u<n.startX&&s.translate<=s.maxTranslate()||u>n.startX&&s.translate>=s.minTranslate())return;if(t.activeElement&&t.activeElement.matches(i.focusableElements)&&t.activeElement!==p.target&&"mouse"!==p.pointerType&&t.activeElement.blur(),t.activeElement&&p.target===t.activeElement&&p.target.matches(i.focusableElements))return i.isMoved=!0,void(s.allowClick=!1);i.allowTouchCallbacks&&s.emit("touchMove",p),n.previousX=n.currentX,n.previousY=n.currentY,n.currentX=u,n.currentY=m;const h=n.currentX-n.startX,f=n.currentY-n.startY;if(s.params.threshold&&Math.sqrt(h**2+f**2)<s.params.threshold)return;if(void 0===i.isScrolling){let e;s.isHorizontal()&&n.currentY===n.startY||s.isVertical()&&n.currentX===n.startX?i.isScrolling=!1:h*h+f*f>=25&&(e=180*Math.atan2(Math.abs(f),Math.abs(h))/Math.PI,i.isScrolling=s.isHorizontal()?e>r.touchAngle:90-e>r.touchAngle)}if(i.isScrolling&&s.emit("touchMoveOpposite",p),void 0===i.startMoving&&(n.currentX===n.startX&&n.currentY===n.startY||(i.startMoving=!0)),i.isScrolling||"touchmove"===p.type&&i.preventTouchMoveFromPointerMove)return void(i.isTouched=!1);if(!i.startMoving)return;s.allowClick=!1,!r.cssMode&&p.cancelable&&p.preventDefault(),r.touchMoveStopPropagation&&!r.nested&&p.stopPropagation();let g=s.isHorizontal()?h:f,v=s.isHorizontal()?n.currentX-n.previousX:n.currentY-n.previousY;r.oneWayMovement&&(g=Math.abs(g)*(l?1:-1),v=Math.abs(v)*(l?1:-1)),n.diff=g,g*=r.touchRatio,l&&(g=-g,v=-v);const w=s.touchesDirection;s.swipeDirection=g>0?"prev":"next",s.touchesDirection=v>0?"prev":"next";const b=s.params.loop&&!r.cssMode,y="next"===s.touchesDirection&&s.allowSlideNext||"prev"===s.touchesDirection&&s.allowSlidePrev;if(!i.isMoved){if(b&&y&&s.loopFix({direction:s.swipeDirection}),i.startTranslate=s.getTranslate(),s.setTransition(0),s.animating){const e=new window.CustomEvent("transitionend",{bubbles:!0,cancelable:!0,detail:{bySwiperTouchMove:!0}});s.wrapperEl.dispatchEvent(e)}i.allowMomentumBounce=!1,!r.grabCursor||!0!==s.allowSlideNext&&!0!==s.allowSlidePrev||s.setGrabCursor(!0),s.emit("sliderFirstMove",p)}if((new Date).getTime(),i.isMoved&&i.allowThresholdMove&&w!==s.touchesDirection&&b&&y&&Math.abs(g)>=1)return Object.assign(n,{startX:u,startY:m,currentX:u,currentY:m,startTranslate:i.currentTranslate}),i.loopSwapReset=!0,void(i.startTranslate=i.currentTranslate);s.emit("sliderMove",p),i.isMoved=!0,i.currentTranslate=g+i.startTranslate;let E=!0,x=r.resistanceRatio;if(r.touchReleaseOnEdges&&(x=0),g>0?(b&&y&&i.allowThresholdMove&&i.currentTranslate>(r.centeredSlides?s.minTranslate()-s.slidesSizesGrid[s.activeIndex+1]-("auto"!==r.slidesPerView&&s.slides.length-r.slidesPerView>=2?s.slidesSizesGrid[s.activeIndex+1]+s.params.spaceBetween:0)-s.params.spaceBetween:s.minTranslate())&&s.loopFix({direction:"prev",setTranslate:!0,activeSlideIndex:0}),i.currentTranslate>s.minTranslate()&&(E=!1,r.resistance&&(i.currentTranslate=s.minTranslate()-1+(-s.minTranslate()+i.startTranslate+g)**x))):g<0&&(b&&y&&i.allowThresholdMove&&i.currentTranslate<(r.centeredSlides?s.maxTranslate()+s.slidesSizesGrid[s.slidesSizesGrid.length-1]+s.params.spaceBetween+("auto"!==r.slidesPerView&&s.slides.length-r.slidesPerView>=2?s.slidesSizesGrid[s.slidesSizesGrid.length-1]+s.params.spaceBetween:0):s.maxTranslate())&&s.loopFix({direction:"next",setTranslate:!0,activeSlideIndex:s.slides.length-("auto"===r.slidesPerView?s.slidesPerViewDynamic():Math.ceil(parseFloat(r.slidesPerView,10)))}),i.currentTranslate<s.maxTranslate()&&(E=!1,r.resistance&&(i.currentTranslate=s.maxTranslate()+1-(s.maxTranslate()-i.startTranslate-g)**x))),E&&(p.preventedByNestedSwiper=!0),!s.allowSlideNext&&"next"===s.swipeDirection&&i.currentTranslate<i.startTranslate&&(i.currentTranslate=i.startTranslate),!s.allowSlidePrev&&"prev"===s.swipeDirection&&i.currentTranslate>i.startTranslate&&(i.currentTranslate=i.startTranslate),s.allowSlidePrev||s.allowSlideNext||(i.currentTranslate=i.startTranslate),r.threshold>0){if(!(Math.abs(g)>r.threshold||i.allowThresholdMove))return void(i.currentTranslate=i.startTranslate);if(!i.allowThresholdMove)return i.allowThresholdMove=!0,n.startX=n.currentX,n.startY=n.currentY,i.currentTranslate=i.startTranslate,void(n.diff=s.isHorizontal()?n.currentX-n.startX:n.currentY-n.startY)}r.followFinger&&!r.cssMode&&((r.freeMode&&r.freeMode.enabled&&s.freeMode||r.watchSlidesProgress)&&(s.updateActiveIndex(),s.updateSlidesClasses()),r.freeMode&&r.freeMode.enabled&&s.freeMode&&s.freeMode.onTouchMove(),s.updateProgress(i.currentTranslate),s.setTranslate(i.currentTranslate))}function _(e){const t=this,s=t.touchEventsData;let a,i=e;i.originalEvent&&(i=i.originalEvent);if("touchend"===i.type||"touchcancel"===i.type){if(a=[...i.changedTouches].filter((e=>e.identifier===s.touchId))[0],!a||a.identifier!==s.touchId)return}else{if(null!==s.touchId)return;if(i.pointerId!==s.pointerId)return;a=i}if(["pointercancel","pointerout","pointerleave","contextmenu"].includes(i.type)){if(!(["pointercancel","contextmenu"].includes(i.type)&&(t.browser.isSafari||t.browser.isWebView)))return}s.pointerId=null,s.touchId=null;const{params:r,touches:n,rtlTranslate:d,slidesGrid:c,enabled:p}=t;if(!p)return;if(!r.simulateTouch&&"mouse"===i.pointerType)return;if(s.allowTouchCallbacks&&t.emit("touchEnd",i),s.allowTouchCallbacks=!1,!s.isTouched)return s.isMoved&&r.grabCursor&&t.setGrabCursor(!1),s.isMoved=!1,void(s.startMoving=!1);r.grabCursor&&s.isMoved&&s.isTouched&&(!0===t.allowSlideNext||!0===t.allowSlidePrev)&&t.setGrabCursor(!1);const u=o(),m=u-s.touchStartTime;if(t.allowClick){const e=i.path||i.composedPath&&i.composedPath();t.updateClickedSlide(e&&e[0]||i.target,e),t.emit("tap click",i),m<300&&u-s.lastClickTime<300&&t.emit("doubleTap doubleClick",i)}if(s.lastClickTime=o(),l((()=>{t.destroyed||(t.allowClick=!0)})),!s.isTouched||!s.isMoved||!t.swipeDirection||0===n.diff&&!s.loopSwapReset||s.currentTranslate===s.startTranslate&&!s.loopSwapReset)return s.isTouched=!1,s.isMoved=!1,void(s.startMoving=!1);let h;if(s.isTouched=!1,s.isMoved=!1,s.startMoving=!1,h=r.followFinger?d?t.translate:-t.translate:-s.currentTranslate,r.cssMode)return;if(r.freeMode&&r.freeMode.enabled)return void t.freeMode.onTouchEnd({currentPos:h});const f=h>=-t.maxTranslate()&&!t.params.loop;let g=0,v=t.slidesSizesGrid[0];for(let e=0;e<c.length;e+=e<r.slidesPerGroupSkip?1:r.slidesPerGroup){const t=e<r.slidesPerGroupSkip-1?1:r.slidesPerGroup;void 0!==c[e+t]?(f||h>=c[e]&&h<c[e+t])&&(g=e,v=c[e+t]-c[e]):(f||h>=c[e])&&(g=e,v=c[c.length-1]-c[c.length-2])}let w=null,b=null;r.rewind&&(t.isBeginning?b=r.virtual&&r.virtual.enabled&&t.virtual?t.virtual.slides.length-1:t.slides.length-1:t.isEnd&&(w=0));const y=(h-c[g])/v,E=g<r.slidesPerGroupSkip-1?1:r.slidesPerGroup;if(m>r.longSwipesMs){if(!r.longSwipes)return void t.slideTo(t.activeIndex);"next"===t.swipeDirection&&(y>=r.longSwipesRatio?t.slideTo(r.rewind&&t.isEnd?w:g+E):t.slideTo(g)),"prev"===t.swipeDirection&&(y>1-r.longSwipesRatio?t.slideTo(g+E):null!==b&&y<0&&Math.abs(y)>r.longSwipesRatio?t.slideTo(b):t.slideTo(g))}else{if(!r.shortSwipes)return void t.slideTo(t.activeIndex);t.navigation&&(i.target===t.navigation.nextEl||i.target===t.navigation.prevEl)?i.target===t.navigation.nextEl?t.slideTo(g+E):t.slideTo(g):("next"===t.swipeDirection&&t.slideTo(null!==w?w:g+E),"prev"===t.swipeDirection&&t.slideTo(null!==b?b:g))}}function W(){const e=this,{params:t,el:s}=e;if(s&&0===s.offsetWidth)return;t.breakpoints&&e.setBreakpoint();const{allowSlideNext:a,allowSlidePrev:i,snapGrid:r}=e,n=e.virtual&&e.params.virtual.enabled;e.allowSlideNext=!0,e.allowSlidePrev=!0,e.updateSize(),e.updateSlides(),e.updateSlidesClasses();const l=n&&t.loop;!("auto"===t.slidesPerView||t.slidesPerView>1)||!e.isEnd||e.isBeginning||e.params.centeredSlides||l?e.params.loop&&!n?e.slideToLoop(e.realIndex,0,!1,!0):e.slideTo(e.activeIndex,0,!1,!0):e.slideTo(e.slides.length-1,0,!1,!0),e.autoplay&&e.autoplay.running&&e.autoplay.paused&&(clearTimeout(e.autoplay.resizeTimeout),e.autoplay.resizeTimeout=setTimeout((()=>{e.autoplay&&e.autoplay.running&&e.autoplay.paused&&e.autoplay.resume()}),500)),e.allowSlidePrev=i,e.allowSlideNext=a,e.params.watchOverflow&&r!==e.snapGrid&&e.checkOverflow()}function j(e){const t=this;t.enabled&&(t.allowClick||(t.params.preventClicks&&e.preventDefault(),t.params.preventClicksPropagation&&t.animating&&(e.stopPropagation(),e.stopImmediatePropagation())))}function U(){const e=this,{wrapperEl:t,rtlTranslate:s,enabled:a}=e;if(!a)return;let i;e.previousTranslate=e.translate,e.isHorizontal()?e.translate=-t.scrollLeft:e.translate=-t.scrollTop,0===e.translate&&(e.translate=0),e.updateActiveIndex(),e.updateSlidesClasses();const r=e.maxTranslate()-e.minTranslate();i=0===r?0:(e.translate-e.minTranslate())/r,i!==e.progress&&e.updateProgress(s?-e.translate:e.translate),e.emit("setTranslate",e.translate,!1)}function K(e){const t=this;D(t,e.target),t.params.cssMode||"auto"!==t.params.slidesPerView&&!t.params.autoHeight||t.update()}function Z(){const e=this;e.documentTouchHandlerProceeded||(e.documentTouchHandlerProceeded=!0,e.params.touchReleaseOnEdges&&(e.el.style.touchAction="auto"))}const Q=(e,t)=>{const s=a(),{params:i,el:r,wrapperEl:n,device:l}=e,o=!!i.nested,d="on"===t?"addEventListener":"removeEventListener",c=t;r&&"string"!=typeof r&&(s[d]("touchstart",e.onDocumentTouchStart,{passive:!1,capture:o}),r[d]("touchstart",e.onTouchStart,{passive:!1}),r[d]("pointerdown",e.onTouchStart,{passive:!1}),s[d]("touchmove",e.onTouchMove,{passive:!1,capture:o}),s[d]("pointermove",e.onTouchMove,{passive:!1,capture:o}),s[d]("touchend",e.onTouchEnd,{passive:!0}),s[d]("pointerup",e.onTouchEnd,{passive:!0}),s[d]("pointercancel",e.onTouchEnd,{passive:!0}),s[d]("touchcancel",e.onTouchEnd,{passive:!0}),s[d]("pointerout",e.onTouchEnd,{passive:!0}),s[d]("pointerleave",e.onTouchEnd,{passive:!0}),s[d]("contextmenu",e.onTouchEnd,{passive:!0}),(i.preventClicks||i.preventClicksPropagation)&&r[d]("click",e.onClick,!0),i.cssMode&&n[d]("scroll",e.onScroll),i.updateOnWindowResize?e[c](l.ios||l.android?"resize orientationchange observerUpdate":"resize observerUpdate",W,!0):e[c]("observerUpdate",W,!0),r[d]("load",e.onLoad,{capture:!0}))};const J=(e,t)=>e.grid&&t.grid&&t.grid.rows>1;var ee={init:!0,direction:"horizontal",oneWayMovement:!1,swiperElementNodeName:"SWIPER-CONTAINER",touchEventsTarget:"wrapper",initialSlide:0,speed:300,cssMode:!1,updateOnWindowResize:!0,resizeObserver:!0,nested:!1,createElements:!1,eventsPrefix:"swiper",enabled:!0,focusableElements:"input, select, option, textarea, button, video, label",width:null,height:null,preventInteractionOnTransition:!1,userAgent:null,url:null,edgeSwipeDetection:!1,edgeSwipeThreshold:20,autoHeight:!1,setWrapperSize:!1,virtualTranslate:!1,effect:"slide",breakpoints:void 0,breakpointsBase:"window",spaceBetween:0,slidesPerView:1,slidesPerGroup:1,slidesPerGroupSkip:0,slidesPerGroupAuto:!1,centeredSlides:!1,centeredSlidesBounds:!1,slidesOffsetBefore:0,slidesOffsetAfter:0,normalizeSlideIndex:!0,centerInsufficientSlides:!1,watchOverflow:!0,roundLengths:!1,touchRatio:1,touchAngle:45,simulateTouch:!0,shortSwipes:!0,longSwipes:!0,longSwipesRatio:.5,longSwipesMs:300,followFinger:!0,allowTouchMove:!0,threshold:5,touchMoveStopPropagation:!1,touchStartPreventDefault:!0,touchStartForcePreventDefault:!1,touchReleaseOnEdges:!1,uniqueNavElements:!0,resistance:!0,resistanceRatio:.85,watchSlidesProgress:!1,grabCursor:!1,preventClicks:!0,preventClicksPropagation:!0,slideToClickedSlide:!1,loop:!1,loopAddBlankSlides:!0,loopAdditionalSlides:0,loopPreventsSliding:!0,rewind:!1,allowSlidePrev:!0,allowSlideNext:!0,swipeHandler:null,noSwiping:!0,noSwipingClass:"swiper-no-swiping",noSwipingSelector:null,passiveListeners:!0,maxBackfaceHiddenSlides:10,containerModifierClass:"swiper-",slideClass:"swiper-slide",slideBlankClass:"swiper-slide-blank",slideActiveClass:"swiper-slide-active",slideVisibleClass:"swiper-slide-visible",slideFullyVisibleClass:"swiper-slide-fully-visible",slideNextClass:"swiper-slide-next",slidePrevClass:"swiper-slide-prev",wrapperClass:"swiper-wrapper",lazyPreloaderClass:"swiper-lazy-preloader",lazyPreloadPrevNext:0,runCallbacksOnInit:!0,_emitClasses:!1};function te(e,t){return function(s){void 0===s&&(s={});const a=Object.keys(s)[0],i=s[a];"object"==typeof i&&null!==i?(!0===e[a]&&(e[a]={enabled:!0}),"navigation"===a&&e[a]&&e[a].enabled&&!e[a].prevEl&&!e[a].nextEl&&(e[a].auto=!0),["pagination","scrollbar"].indexOf(a)>=0&&e[a]&&e[a].enabled&&!e[a].el&&(e[a].auto=!0),a in e&&"enabled"in i?("object"!=typeof e[a]||"enabled"in e[a]||(e[a].enabled=!0),e[a]||(e[a]={enabled:!1}),p(t,s)):p(t,s)):p(t,s)}}const se={eventsEmitter:$,update:B,translate:N,transition:{setTransition:function(e,t){const s=this;s.params.cssMode||(s.wrapperEl.style.transitionDuration=`${e}ms`,s.wrapperEl.style.transitionDelay=0===e?"0ms":""),s.emit("setTransition",e,t)},transitionStart:function(e,t){void 0===e&&(e=!0);const s=this,{params:a}=s;a.cssMode||(a.autoHeight&&s.updateAutoHeight(),X({swiper:s,runCallbacks:e,direction:t,step:"Start"}))},transitionEnd:function(e,t){void 0===e&&(e=!0);const s=this,{params:a}=s;s.animating=!1,a.cssMode||(s.setTransition(0),X({swiper:s,runCallbacks:e,direction:t,step:"End"}))}},slide:Y,loop:R,grabCursor:{setGrabCursor:function(e){const t=this;if(!t.params.simulateTouch||t.params.watchOverflow&&t.isLocked||t.params.cssMode)return;const s="container"===t.params.touchEventsTarget?t.el:t.wrapperEl;t.isElement&&(t.__preventObserver__=!0),s.style.cursor="move",s.style.cursor=e?"grabbing":"grab",t.isElement&&requestAnimationFrame((()=>{t.__preventObserver__=!1}))},unsetGrabCursor:function(){const e=this;e.params.watchOverflow&&e.isLocked||e.params.cssMode||(e.isElement&&(e.__preventObserver__=!0),e["container"===e.params.touchEventsTarget?"el":"wrapperEl"].style.cursor="",e.isElement&&requestAnimationFrame((()=>{e.__preventObserver__=!1})))}},events:{attachEvents:function(){const e=this,{params:t}=e;e.onTouchStart=F.bind(e),e.onTouchMove=V.bind(e),e.onTouchEnd=_.bind(e),e.onDocumentTouchStart=Z.bind(e),t.cssMode&&(e.onScroll=U.bind(e)),e.onClick=j.bind(e),e.onLoad=K.bind(e),Q(e,"on")},detachEvents:function(){Q(this,"off")}},breakpoints:{setBreakpoint:function(){const e=this,{realIndex:t,initialized:s,params:a,el:i}=e,r=a.breakpoints;if(!r||r&&0===Object.keys(r).length)return;const n=e.getBreakpoint(r,e.params.breakpointsBase,e.el);if(!n||e.currentBreakpoint===n)return;const l=(n in r?r[n]:void 0)||e.originalParams,o=J(e,a),d=J(e,l),c=e.params.grabCursor,u=l.grabCursor,m=a.enabled;o&&!d?(i.classList.remove(`${a.containerModifierClass}grid`,`${a.containerModifierClass}grid-column`),e.emitContainerClasses()):!o&&d&&(i.classList.add(`${a.containerModifierClass}grid`),(l.grid.fill&&"column"===l.grid.fill||!l.grid.fill&&"column"===a.grid.fill)&&i.classList.add(`${a.containerModifierClass}grid-column`),e.emitContainerClasses()),c&&!u?e.unsetGrabCursor():!c&&u&&e.setGrabCursor(),["navigation","pagination","scrollbar"].forEach((t=>{if(void 0===l[t])return;const s=a[t]&&a[t].enabled,i=l[t]&&l[t].enabled;s&&!i&&e[t].disable(),!s&&i&&e[t].enable()}));const h=l.direction&&l.direction!==a.direction,f=a.loop&&(l.slidesPerView!==a.slidesPerView||h),g=a.loop;h&&s&&e.changeDirection(),p(e.params,l);const v=e.params.enabled,w=e.params.loop;Object.assign(e,{allowTouchMove:e.params.allowTouchMove,allowSlideNext:e.params.allowSlideNext,allowSlidePrev:e.params.allowSlidePrev}),m&&!v?e.disable():!m&&v&&e.enable(),e.currentBreakpoint=n,e.emit("_beforeBreakpoint",l),s&&(f?(e.loopDestroy(),e.loopCreate(t),e.updateSlides()):!g&&w?(e.loopCreate(t),e.updateSlides()):g&&!w&&e.loopDestroy()),e.emit("breakpoint",l)},getBreakpoint:function(e,t,s){if(void 0===t&&(t="window"),!e||"container"===t&&!s)return;let a=!1;const i=r(),n="window"===t?i.innerHeight:s.clientHeight,l=Object.keys(e).map((e=>{if("string"==typeof e&&0===e.indexOf("@")){const t=parseFloat(e.substr(1));return{value:n*t,point:e}}return{value:e,point:e}}));l.sort(((e,t)=>parseInt(e.value,10)-parseInt(t.value,10)));for(let e=0;e<l.length;e+=1){const{point:r,value:n}=l[e];"window"===t?i.matchMedia(`(min-width: ${n}px)`).matches&&(a=r):n<=s.clientWidth&&(a=r)}return a||"max"}},checkOverflow:{checkOverflow:function(){const e=this,{isLocked:t,params:s}=e,{slidesOffsetBefore:a}=s;if(a){const t=e.slides.length-1,s=e.slidesGrid[t]+e.slidesSizesGrid[t]+2*a;e.isLocked=e.size>s}else e.isLocked=1===e.snapGrid.length;!0===s.allowSlideNext&&(e.allowSlideNext=!e.isLocked),!0===s.allowSlidePrev&&(e.allowSlidePrev=!e.isLocked),t&&t!==e.isLocked&&(e.isEnd=!1),t!==e.isLocked&&e.emit(e.isLocked?"lock":"unlock")}},classes:{addClasses:function(){const e=this,{classNames:t,params:s,rtl:a,el:i,device:r}=e,n=function(e,t){const s=[];return e.forEach((e=>{"object"==typeof e?Object.keys(e).forEach((a=>{e[a]&&s.push(t+a)})):"string"==typeof e&&s.push(t+e)})),s}(["initialized",s.direction,{"free-mode":e.params.freeMode&&s.freeMode.enabled},{autoheight:s.autoHeight},{rtl:a},{grid:s.grid&&s.grid.rows>1},{"grid-column":s.grid&&s.grid.rows>1&&"column"===s.grid.fill},{android:r.android},{ios:r.ios},{"css-mode":s.cssMode},{centered:s.cssMode&&s.centeredSlides},{"watch-progress":s.watchSlidesProgress}],s.containerModifierClass);t.push(...n),i.classList.add(...t),e.emitContainerClasses()},removeClasses:function(){const{el:e,classNames:t}=this;e&&"string"!=typeof e&&(e.classList.remove(...t),this.emitContainerClasses())}}},ae={};class ie{constructor(){let e,t;for(var s=arguments.length,i=new Array(s),r=0;r<s;r++)i[r]=arguments[r];1===i.length&&i[0].constructor&&"Object"===Object.prototype.toString.call(i[0]).slice(8,-1)?t=i[0]:[e,t]=i,t||(t={}),t=p({},t),e&&!t.el&&(t.el=e);const n=a();if(t.el&&"string"==typeof t.el&&n.querySelectorAll(t.el).length>1){const e=[];return n.querySelectorAll(t.el).forEach((s=>{const a=p({},t,{el:s});e.push(new ie(a))})),e}const l=this;l.__swiper__=!0,l.support=I(),l.device=z({userAgent:t.userAgent}),l.browser=A(),l.eventsListeners={},l.eventsAnyListeners=[],l.modules=[...l.__modules__],t.modules&&Array.isArray(t.modules)&&l.modules.push(...t.modules);const o={};l.modules.forEach((e=>{e({params:t,swiper:l,extendParams:te(t,o),on:l.on.bind(l),once:l.once.bind(l),off:l.off.bind(l),emit:l.emit.bind(l)})}));const d=p({},ee,o);return l.params=p({},d,ae,t),l.originalParams=p({},l.params),l.passedParams=p({},t),l.params&&l.params.on&&Object.keys(l.params.on).forEach((e=>{l.on(e,l.params.on[e])})),l.params&&l.params.onAny&&l.onAny(l.params.onAny),Object.assign(l,{enabled:l.params.enabled,el:e,classNames:[],slides:[],slidesGrid:[],snapGrid:[],slidesSizesGrid:[],isHorizontal:()=>"horizontal"===l.params.direction,isVertical:()=>"vertical"===l.params.direction,activeIndex:0,realIndex:0,isBeginning:!0,isEnd:!1,translate:0,previousTranslate:0,progress:0,velocity:0,animating:!1,cssOverflowAdjustment(){return Math.trunc(this.translate/2**23)*2**23},allowSlideNext:l.params.allowSlideNext,allowSlidePrev:l.params.allowSlidePrev,touchEventsData:{isTouched:void 0,isMoved:void 0,allowTouchCallbacks:void 0,touchStartTime:void 0,isScrolling:void 0,currentTranslate:void 0,startTranslate:void 0,allowThresholdMove:void 0,focusableElements:l.params.focusableElements,lastClickTime:0,clickTimeout:void 0,velocities:[],allowMomentumBounce:void 0,startMoving:void 0,pointerId:null,touchId:null},allowClick:!0,allowTouchMove:l.params.allowTouchMove,touches:{startX:0,startY:0,currentX:0,currentY:0,diff:0},imagesToLoad:[],imagesLoaded:0}),l.emit("_swiper"),l.params.init&&l.init(),l}getDirectionLabel(e){return this.isHorizontal()?e:{width:"height","margin-top":"margin-left","margin-bottom ":"margin-right","margin-left":"margin-top","margin-right":"margin-bottom","padding-left":"padding-top","padding-right":"padding-bottom",marginRight:"marginBottom"}[e]}getSlideIndex(e){const{slidesEl:t,params:s}=this,a=y(f(t,`.${s.slideClass}, swiper-slide`)[0]);return y(e)-a}getSlideIndexByData(e){return this.getSlideIndex(this.slides.filter((t=>1*t.getAttribute("data-swiper-slide-index")===e))[0])}recalcSlides(){const{slidesEl:e,params:t}=this;this.slides=f(e,`.${t.slideClass}, swiper-slide`)}enable(){const e=this;e.enabled||(e.enabled=!0,e.params.grabCursor&&e.setGrabCursor(),e.emit("enable"))}disable(){const e=this;e.enabled&&(e.enabled=!1,e.params.grabCursor&&e.unsetGrabCursor(),e.emit("disable"))}setProgress(e,t){const s=this;e=Math.min(Math.max(e,0),1);const a=s.minTranslate(),i=(s.maxTranslate()-a)*e+a;s.translateTo(i,void 0===t?0:t),s.updateActiveIndex(),s.updateSlidesClasses()}emitContainerClasses(){const e=this;if(!e.params._emitClasses||!e.el)return;const t=e.el.className.split(" ").filter((t=>0===t.indexOf("swiper")||0===t.indexOf(e.params.containerModifierClass)));e.emit("_containerClasses",t.join(" "))}getSlideClasses(e){const t=this;return t.destroyed?"":e.className.split(" ").filter((e=>0===e.indexOf("swiper-slide")||0===e.indexOf(t.params.slideClass))).join(" ")}emitSlidesClasses(){const e=this;if(!e.params._emitClasses||!e.el)return;const t=[];e.slides.forEach((s=>{const a=e.getSlideClasses(s);t.push({slideEl:s,classNames:a}),e.emit("_slideClass",s,a)})),e.emit("_slideClasses",t)}slidesPerViewDynamic(e,t){void 0===e&&(e="current"),void 0===t&&(t=!1);const{params:s,slides:a,slidesGrid:i,slidesSizesGrid:r,size:n,activeIndex:l}=this;let o=1;if("number"==typeof s.slidesPerView)return s.slidesPerView;if(s.centeredSlides){let e,t=a[l]?Math.ceil(a[l].swiperSlideSize):0;for(let s=l+1;s<a.length;s+=1)a[s]&&!e&&(t+=Math.ceil(a[s].swiperSlideSize),o+=1,t>n&&(e=!0));for(let s=l-1;s>=0;s-=1)a[s]&&!e&&(t+=a[s].swiperSlideSize,o+=1,t>n&&(e=!0))}else if("current"===e)for(let e=l+1;e<a.length;e+=1){(t?i[e]+r[e]-i[l]<n:i[e]-i[l]<n)&&(o+=1)}else for(let e=l-1;e>=0;e-=1){i[l]-i[e]<n&&(o+=1)}return o}update(){const e=this;if(!e||e.destroyed)return;const{snapGrid:t,params:s}=e;function a(){const t=e.rtlTranslate?-1*e.translate:e.translate,s=Math.min(Math.max(t,e.maxTranslate()),e.minTranslate());e.setTranslate(s),e.updateActiveIndex(),e.updateSlidesClasses()}let i;if(s.breakpoints&&e.setBreakpoint(),[...e.el.querySelectorAll('[loading="lazy"]')].forEach((t=>{t.complete&&D(e,t)})),e.updateSize(),e.updateSlides(),e.updateProgress(),e.updateSlidesClasses(),s.freeMode&&s.freeMode.enabled&&!s.cssMode)a(),s.autoHeight&&e.updateAutoHeight();else{if(("auto"===s.slidesPerView||s.slidesPerView>1)&&e.isEnd&&!s.centeredSlides){const t=e.virtual&&s.virtual.enabled?e.virtual.slides:e.slides;i=e.slideTo(t.length-1,0,!1,!0)}else i=e.slideTo(e.activeIndex,0,!1,!0);i||a()}s.watchOverflow&&t!==e.snapGrid&&e.checkOverflow(),e.emit("update")}changeDirection(e,t){void 0===t&&(t=!0);const s=this,a=s.params.direction;return e||(e="horizontal"===a?"vertical":"horizontal"),e===a||"horizontal"!==e&&"vertical"!==e||(s.el.classList.remove(`${s.params.containerModifierClass}${a}`),s.el.classList.add(`${s.params.containerModifierClass}${e}`),s.emitContainerClasses(),s.params.direction=e,s.slides.forEach((t=>{"vertical"===e?t.style.width="":t.style.height=""})),s.emit("changeDirection"),t&&s.update()),s}changeLanguageDirection(e){const t=this;t.rtl&&"rtl"===e||!t.rtl&&"ltr"===e||(t.rtl="rtl"===e,t.rtlTranslate="horizontal"===t.params.direction&&t.rtl,t.rtl?(t.el.classList.add(`${t.params.containerModifierClass}rtl`),t.el.dir="rtl"):(t.el.classList.remove(`${t.params.containerModifierClass}rtl`),t.el.dir="ltr"),t.update())}mount(e){const t=this;if(t.mounted)return!0;let s=e||t.params.el;if("string"==typeof s&&(s=document.querySelector(s)),!s)return!1;s.swiper=t,s.parentNode&&s.parentNode.host&&s.parentNode.host.nodeName===t.params.swiperElementNodeName.toUpperCase()&&(t.isElement=!0);const a=()=>`.${(t.params.wrapperClass||"").trim().split(" ").join(".")}`;let i=(()=>{if(s&&s.shadowRoot&&s.shadowRoot.querySelector){return s.shadowRoot.querySelector(a())}return f(s,a())[0]})();return!i&&t.params.createElements&&(i=v("div",t.params.wrapperClass),s.append(i),f(s,`.${t.params.slideClass}`).forEach((e=>{i.append(e)}))),Object.assign(t,{el:s,wrapperEl:i,slidesEl:t.isElement&&!s.parentNode.host.slideSlots?s.parentNode.host:i,hostEl:t.isElement?s.parentNode.host:s,mounted:!0,rtl:"rtl"===s.dir.toLowerCase()||"rtl"===b(s,"direction"),rtlTranslate:"horizontal"===t.params.direction&&("rtl"===s.dir.toLowerCase()||"rtl"===b(s,"direction")),wrongRTL:"-webkit-box"===b(i,"display")}),!0}init(e){const t=this;if(t.initialized)return t;if(!1===t.mount(e))return t;t.emit("beforeInit"),t.params.breakpoints&&t.setBreakpoint(),t.addClasses(),t.updateSize(),t.updateSlides(),t.params.watchOverflow&&t.checkOverflow(),t.params.grabCursor&&t.enabled&&t.setGrabCursor(),t.params.loop&&t.virtual&&t.params.virtual.enabled?t.slideTo(t.params.initialSlide+t.virtual.slidesBefore,0,t.params.runCallbacksOnInit,!1,!0):t.slideTo(t.params.initialSlide,0,t.params.runCallbacksOnInit,!1,!0),t.params.loop&&t.loopCreate(),t.attachEvents();const s=[...t.el.querySelectorAll('[loading="lazy"]')];return t.isElement&&s.push(...t.hostEl.querySelectorAll('[loading="lazy"]')),s.forEach((e=>{e.complete?D(t,e):e.addEventListener("load",(e=>{D(t,e.target)}))})),H(t),t.initialized=!0,H(t),t.emit("init"),t.emit("afterInit"),t}destroy(e,t){void 0===e&&(e=!0),void 0===t&&(t=!0);const s=this,{params:a,el:i,wrapperEl:r,slides:n}=s;return void 0===s.params||s.destroyed||(s.emit("beforeDestroy"),s.initialized=!1,s.detachEvents(),a.loop&&s.loopDestroy(),t&&(s.removeClasses(),i&&"string"!=typeof i&&i.removeAttribute("style"),r&&r.removeAttribute("style"),n&&n.length&&n.forEach((e=>{e.classList.remove(a.slideVisibleClass,a.slideFullyVisibleClass,a.slideActiveClass,a.slideNextClass,a.slidePrevClass),e.removeAttribute("style"),e.removeAttribute("data-swiper-slide-index")}))),s.emit("destroy"),Object.keys(s.eventsListeners).forEach((e=>{s.off(e)})),!1!==e&&(s.el&&"string"!=typeof s.el&&(s.el.swiper=null),function(e){const t=e;Object.keys(t).forEach((e=>{try{t[e]=null}catch(e){}try{delete t[e]}catch(e){}}))}(s)),s.destroyed=!0),null}static extendDefaults(e){p(ae,e)}static get extendedDefaults(){return ae}static get defaults(){return ee}static installModule(e){ie.prototype.__modules__||(ie.prototype.__modules__=[]);const t=ie.prototype.__modules__;"function"==typeof e&&t.indexOf(e)<0&&t.push(e)}static use(e){return Array.isArray(e)?(e.forEach((e=>ie.installModule(e))),ie):(ie.installModule(e),ie)}}function re(e,t,s,a){return e.params.createElements&&Object.keys(a).forEach((i=>{if(!s[i]&&!0===s.auto){let r=f(e.el,`.${a[i]}`)[0];r||(r=v("div",a[i]),r.className=a[i],e.el.append(r)),s[i]=r,t[i]=r}})),s}function ne(e){return void 0===e&&(e=""),`.${e.trim().replace(/([\.:!+\/])/g,"\\$1").replace(/ /g,".")}`}function le(e){const t=this,{params:s,slidesEl:a}=t;s.loop&&t.loopDestroy();const i=e=>{if("string"==typeof e){const t=document.createElement("div");t.innerHTML=e,a.append(t.children[0]),t.innerHTML=""}else a.append(e)};if("object"==typeof e&&"length"in e)for(let t=0;t<e.length;t+=1)e[t]&&i(e[t]);else i(e);t.recalcSlides(),s.loop&&t.loopCreate(),s.observer&&!t.isElement||t.update()}function oe(e){const t=this,{params:s,activeIndex:a,slidesEl:i}=t;s.loop&&t.loopDestroy();let r=a+1;const n=e=>{if("string"==typeof e){const t=document.createElement("div");t.innerHTML=e,i.prepend(t.children[0]),t.innerHTML=""}else i.prepend(e)};if("object"==typeof e&&"length"in e){for(let t=0;t<e.length;t+=1)e[t]&&n(e[t]);r=a+e.length}else n(e);t.recalcSlides(),s.loop&&t.loopCreate(),s.observer&&!t.isElement||t.update(),t.slideTo(r,0,!1)}function de(e,t){const s=this,{params:a,activeIndex:i,slidesEl:r}=s;let n=i;a.loop&&(n-=s.loopedSlides,s.loopDestroy(),s.recalcSlides());const l=s.slides.length;if(e<=0)return void s.prependSlide(t);if(e>=l)return void s.appendSlide(t);let o=n>e?n+1:n;const d=[];for(let t=l-1;t>=e;t-=1){const e=s.slides[t];e.remove(),d.unshift(e)}if("object"==typeof t&&"length"in t){for(let e=0;e<t.length;e+=1)t[e]&&r.append(t[e]);o=n>e?n+t.length:n}else r.append(t);for(let e=0;e<d.length;e+=1)r.append(d[e]);s.recalcSlides(),a.loop&&s.loopCreate(),a.observer&&!s.isElement||s.update(),a.loop?s.slideTo(o+s.loopedSlides,0,!1):s.slideTo(o,0,!1)}function ce(e){const t=this,{params:s,activeIndex:a}=t;let i=a;s.loop&&(i-=t.loopedSlides,t.loopDestroy());let r,n=i;if("object"==typeof e&&"length"in e){for(let s=0;s<e.length;s+=1)r=e[s],t.slides[r]&&t.slides[r].remove(),r<n&&(n-=1);n=Math.max(n,0)}else r=e,t.slides[r]&&t.slides[r].remove(),r<n&&(n-=1),n=Math.max(n,0);t.recalcSlides(),s.loop&&t.loopCreate(),s.observer&&!t.isElement||t.update(),s.loop?t.slideTo(n+t.loopedSlides,0,!1):t.slideTo(n,0,!1)}function pe(){const e=this,t=[];for(let s=0;s<e.slides.length;s+=1)t.push(s);e.removeSlide(t)}function ue(e){const{effect:t,swiper:s,on:a,setTranslate:i,setTransition:r,overwriteParams:n,perspective:l,recreateShadows:o,getEffectParams:d}=e;let c;a("beforeInit",(()=>{if(s.params.effect!==t)return;s.classNames.push(`${s.params.containerModifierClass}${t}`),l&&l()&&s.classNames.push(`${s.params.containerModifierClass}3d`);const e=n?n():{};Object.assign(s.params,e),Object.assign(s.originalParams,e)})),a("setTranslate",(()=>{s.params.effect===t&&i()})),a("setTransition",((e,a)=>{s.params.effect===t&&r(a)})),a("transitionEnd",(()=>{if(s.params.effect===t&&o){if(!d||!d().slideShadows)return;s.slides.forEach((e=>{e.querySelectorAll(".swiper-slide-shadow-top, .swiper-slide-shadow-right, .swiper-slide-shadow-bottom, .swiper-slide-shadow-left").forEach((e=>e.remove()))})),o()}})),a("virtualUpdate",(()=>{s.params.effect===t&&(s.slides.length||(c=!0),requestAnimationFrame((()=>{c&&s.slides&&s.slides.length&&(i(),c=!1)})))}))}function me(e,t){const s=h(t);return s!==t&&(s.style.backfaceVisibility="hidden",s.style["-webkit-backface-visibility"]="hidden"),s}function he(e){let{swiper:t,duration:s,transformElements:a,allSlides:i}=e;const{activeIndex:r}=t;if(t.params.virtualTranslate&&0!==s){let e,s=!1;e=i?a:a.filter((e=>{const s=e.classList.contains("swiper-slide-transform")?(e=>{if(!e.parentElement)return t.slides.filter((t=>t.shadowRoot&&t.shadowRoot===e.parentNode))[0];return e.parentElement})(e):e;return t.getSlideIndex(s)===r})),e.forEach((e=>{x(e,(()=>{if(s)return;if(!t||t.destroyed)return;s=!0,t.animating=!1;const e=new window.CustomEvent("transitionend",{bubbles:!0,cancelable:!0});t.wrapperEl.dispatchEvent(e)}))}))}}function fe(e,t,s){const a=`swiper-slide-shadow${s?`-${s}`:""}${e?` swiper-slide-shadow-${e}`:""}`,i=h(t);let r=i.querySelector(`.${a.split(" ").join(".")}`);return r||(r=v("div",a.split(" ")),i.append(r)),r}Object.keys(se).forEach((e=>{Object.keys(se[e]).forEach((t=>{ie.prototype[t]=se[e][t]}))})),ie.use([function(e){let{swiper:t,on:s,emit:a}=e;const i=r();let n=null,l=null;const o=()=>{t&&!t.destroyed&&t.initialized&&(a("beforeResize"),a("resize"))},d=()=>{t&&!t.destroyed&&t.initialized&&a("orientationchange")};s("init",(()=>{t.params.resizeObserver&&void 0!==i.ResizeObserver?t&&!t.destroyed&&t.initialized&&(n=new ResizeObserver((e=>{l=i.requestAnimationFrame((()=>{const{width:s,height:a}=t;let i=s,r=a;e.forEach((e=>{let{contentBoxSize:s,contentRect:a,target:n}=e;n&&n!==t.el||(i=a?a.width:(s[0]||s).inlineSize,r=a?a.height:(s[0]||s).blockSize)})),i===s&&r===a||o()}))})),n.observe(t.el)):(i.addEventListener("resize",o),i.addEventListener("orientationchange",d))})),s("destroy",(()=>{l&&i.cancelAnimationFrame(l),n&&n.unobserve&&t.el&&(n.unobserve(t.el),n=null),i.removeEventListener("resize",o),i.removeEventListener("orientationchange",d)}))},function(e){let{swiper:t,extendParams:s,on:a,emit:i}=e;const n=[],l=r(),o=function(e,s){void 0===s&&(s={});const a=new(l.MutationObserver||l.WebkitMutationObserver)((e=>{if(t.__preventObserver__)return;if(1===e.length)return void i("observerUpdate",e[0]);const s=function(){i("observerUpdate",e[0])};l.requestAnimationFrame?l.requestAnimationFrame(s):l.setTimeout(s,0)}));a.observe(e,{attributes:void 0===s.attributes||s.attributes,childList:t.isElement||(void 0===s.childList||s).childList,characterData:void 0===s.characterData||s.characterData}),n.push(a)};s({observer:!1,observeParents:!1,observeSlideChildren:!1}),a("init",(()=>{if(t.params.observer){if(t.params.observeParents){const e=E(t.hostEl);for(let t=0;t<e.length;t+=1)o(e[t])}o(t.hostEl,{childList:t.params.observeSlideChildren}),o(t.wrapperEl,{attributes:!1})}})),a("destroy",(()=>{n.forEach((e=>{e.disconnect()})),n.splice(0,n.length)}))}]);const ge=[function(e){let t,{swiper:s,extendParams:i,on:r,emit:n}=e;i({virtual:{enabled:!1,slides:[],cache:!0,renderSlide:null,renderExternal:null,renderExternalUpdate:!0,addSlidesBefore:0,addSlidesAfter:0}});const l=a();s.virtual={cache:{},from:void 0,to:void 0,slides:[],offset:0,slidesGrid:[]};const o=l.createElement("div");function d(e,t){const a=s.params.virtual;if(a.cache&&s.virtual.cache[t])return s.virtual.cache[t];let i;return a.renderSlide?(i=a.renderSlide.call(s,e,t),"string"==typeof i&&(o.innerHTML=i,i=o.children[0])):i=s.isElement?v("swiper-slide"):v("div",s.params.slideClass),i.setAttribute("data-swiper-slide-index",t),a.renderSlide||(i.innerHTML=e),a.cache&&(s.virtual.cache[t]=i),i}function c(e,t){const{slidesPerView:a,slidesPerGroup:i,centeredSlides:r,loop:l,initialSlide:o}=s.params;if(t&&!l&&o>0)return;const{addSlidesBefore:c,addSlidesAfter:p}=s.params.virtual,{from:u,to:m,slides:h,slidesGrid:g,offset:v}=s.virtual;s.params.cssMode||s.updateActiveIndex();const w=s.activeIndex||0;let b,y,E;b=s.rtlTranslate?"right":s.isHorizontal()?"left":"top",r?(y=Math.floor(a/2)+i+p,E=Math.floor(a/2)+i+c):(y=a+(i-1)+p,E=(l?a:i)+c);let x=w-E,S=w+y;l||(x=Math.max(x,0),S=Math.min(S,h.length-1));let T=(s.slidesGrid[x]||0)-(s.slidesGrid[0]||0);function M(){s.updateSlides(),s.updateProgress(),s.updateSlidesClasses(),n("virtualUpdate")}if(l&&w>=E?(x-=E,r||(T+=s.slidesGrid[0])):l&&w<E&&(x=-E,r&&(T+=s.slidesGrid[0])),Object.assign(s.virtual,{from:x,to:S,offset:T,slidesGrid:s.slidesGrid,slidesBefore:E,slidesAfter:y}),u===x&&m===S&&!e)return s.slidesGrid!==g&&T!==v&&s.slides.forEach((e=>{e.style[b]=T-Math.abs(s.cssOverflowAdjustment())+"px"})),s.updateProgress(),void n("virtualUpdate");if(s.params.virtual.renderExternal)return s.params.virtual.renderExternal.call(s,{offset:T,from:x,to:S,slides:function(){const e=[];for(let t=x;t<=S;t+=1)e.push(h[t]);return e}()}),void(s.params.virtual.renderExternalUpdate?M():n("virtualUpdate"));const C=[],P=[],L=e=>{let t=e;return e<0?t=h.length+e:t>=h.length&&(t-=h.length),t};if(e)s.slides.filter((e=>e.matches(`.${s.params.slideClass}, swiper-slide`))).forEach((e=>{e.remove()}));else for(let e=u;e<=m;e+=1)if(e<x||e>S){const t=L(e);s.slides.filter((e=>e.matches(`.${s.params.slideClass}[data-swiper-slide-index="${t}"], swiper-slide[data-swiper-slide-index="${t}"]`))).forEach((e=>{e.remove()}))}const I=l?-h.length:0,z=l?2*h.length:h.length;for(let t=I;t<z;t+=1)if(t>=x&&t<=S){const s=L(t);void 0===m||e?P.push(s):(t>m&&P.push(s),t<u&&C.push(s))}if(P.forEach((e=>{s.slidesEl.append(d(h[e],e))})),l)for(let e=C.length-1;e>=0;e-=1){const t=C[e];s.slidesEl.prepend(d(h[t],t))}else C.sort(((e,t)=>t-e)),C.forEach((e=>{s.slidesEl.prepend(d(h[e],e))}));f(s.slidesEl,".swiper-slide, swiper-slide").forEach((e=>{e.style[b]=T-Math.abs(s.cssOverflowAdjustment())+"px"})),M()}r("beforeInit",(()=>{if(!s.params.virtual.enabled)return;let e;if(void 0===s.passedParams.virtual.slides){const t=[...s.slidesEl.children].filter((e=>e.matches(`.${s.params.slideClass}, swiper-slide`)));t&&t.length&&(s.virtual.slides=[...t],e=!0,t.forEach(((e,t)=>{e.setAttribute("data-swiper-slide-index",t),s.virtual.cache[t]=e,e.remove()})))}e||(s.virtual.slides=s.params.virtual.slides),s.classNames.push(`${s.params.containerModifierClass}virtual`),s.params.watchSlidesProgress=!0,s.originalParams.watchSlidesProgress=!0,c(!1,!0)})),r("setTranslate",(()=>{s.params.virtual.enabled&&(s.params.cssMode&&!s._immediateVirtual?(clearTimeout(t),t=setTimeout((()=>{c()}),100)):c())})),r("init update resize",(()=>{s.params.virtual.enabled&&s.params.cssMode&&u(s.wrapperEl,"--swiper-virtual-size",`${s.virtualSize}px`)})),Object.assign(s.virtual,{appendSlide:function(e){if("object"==typeof e&&"length"in e)for(let t=0;t<e.length;t+=1)e[t]&&s.virtual.slides.push(e[t]);else s.virtual.slides.push(e);c(!0)},prependSlide:function(e){const t=s.activeIndex;let a=t+1,i=1;if(Array.isArray(e)){for(let t=0;t<e.length;t+=1)e[t]&&s.virtual.slides.unshift(e[t]);a=t+e.length,i=e.length}else s.virtual.slides.unshift(e);if(s.params.virtual.cache){const e=s.virtual.cache,t={};Object.keys(e).forEach((s=>{const a=e[s],r=a.getAttribute("data-swiper-slide-index");r&&a.setAttribute("data-swiper-slide-index",parseInt(r,10)+i),t[parseInt(s,10)+i]=a})),s.virtual.cache=t}c(!0),s.slideTo(a,0)},removeSlide:function(e){if(null==e)return;let t=s.activeIndex;if(Array.isArray(e))for(let a=e.length-1;a>=0;a-=1)s.params.virtual.cache&&(delete s.virtual.cache[e[a]],Object.keys(s.virtual.cache).forEach((t=>{t>e&&(s.virtual.cache[t-1]=s.virtual.cache[t],s.virtual.cache[t-1].setAttribute("data-swiper-slide-index",t-1),delete s.virtual.cache[t])}))),s.virtual.slides.splice(e[a],1),e[a]<t&&(t-=1),t=Math.max(t,0);else s.params.virtual.cache&&(delete s.virtual.cache[e],Object.keys(s.virtual.cache).forEach((t=>{t>e&&(s.virtual.cache[t-1]=s.virtual.cache[t],s.virtual.cache[t-1].setAttribute("data-swiper-slide-index",t-1),delete s.virtual.cache[t])}))),s.virtual.slides.splice(e,1),e<t&&(t-=1),t=Math.max(t,0);c(!0),s.slideTo(t,0)},removeAllSlides:function(){s.virtual.slides=[],s.params.virtual.cache&&(s.virtual.cache={}),c(!0),s.slideTo(0,0)},update:c})},function(e){let{swiper:t,extendParams:s,on:i,emit:n}=e;const l=a(),o=r();function d(e){if(!t.enabled)return;const{rtlTranslate:s}=t;let a=e;a.originalEvent&&(a=a.originalEvent);const i=a.keyCode||a.charCode,r=t.params.keyboard.pageUpDown,d=r&&33===i,c=r&&34===i,p=37===i,u=39===i,m=38===i,h=40===i;if(!t.allowSlideNext&&(t.isHorizontal()&&u||t.isVertical()&&h||c))return!1;if(!t.allowSlidePrev&&(t.isHorizontal()&&p||t.isVertical()&&m||d))return!1;if(!(a.shiftKey||a.altKey||a.ctrlKey||a.metaKey||l.activeElement&&l.activeElement.nodeName&&("input"===l.activeElement.nodeName.toLowerCase()||"textarea"===l.activeElement.nodeName.toLowerCase()))){if(t.params.keyboard.onlyInViewport&&(d||c||p||u||m||h)){let e=!1;if(E(t.el,`.${t.params.slideClass}, swiper-slide`).length>0&&0===E(t.el,`.${t.params.slideActiveClass}`).length)return;const a=t.el,i=a.clientWidth,r=a.clientHeight,n=o.innerWidth,l=o.innerHeight,d=w(a);s&&(d.left-=a.scrollLeft);const c=[[d.left,d.top],[d.left+i,d.top],[d.left,d.top+r],[d.left+i,d.top+r]];for(let t=0;t<c.length;t+=1){const s=c[t];if(s[0]>=0&&s[0]<=n&&s[1]>=0&&s[1]<=l){if(0===s[0]&&0===s[1])continue;e=!0}}if(!e)return}t.isHorizontal()?((d||c||p||u)&&(a.preventDefault?a.preventDefault():a.returnValue=!1),((c||u)&&!s||(d||p)&&s)&&t.slideNext(),((d||p)&&!s||(c||u)&&s)&&t.slidePrev()):((d||c||m||h)&&(a.preventDefault?a.preventDefault():a.returnValue=!1),(c||h)&&t.slideNext(),(d||m)&&t.slidePrev()),n("keyPress",i)}}function c(){t.keyboard.enabled||(l.addEventListener("keydown",d),t.keyboard.enabled=!0)}function p(){t.keyboard.enabled&&(l.removeEventListener("keydown",d),t.keyboard.enabled=!1)}t.keyboard={enabled:!1},s({keyboard:{enabled:!1,onlyInViewport:!0,pageUpDown:!0}}),i("init",(()=>{t.params.keyboard.enabled&&c()})),i("destroy",(()=>{t.keyboard.enabled&&p()})),Object.assign(t.keyboard,{enable:c,disable:p})},function(e){let{swiper:t,extendParams:s,on:a,emit:i}=e;const n=r();let d;s({mousewheel:{enabled:!1,releaseOnEdges:!1,invert:!1,forceToAxis:!1,sensitivity:1,eventsTarget:"container",thresholdDelta:null,thresholdTime:null,noMousewheelClass:"swiper-no-mousewheel"}}),t.mousewheel={enabled:!1};let c,p=o();const u=[];function m(){t.enabled&&(t.mouseEntered=!0)}function h(){t.enabled&&(t.mouseEntered=!1)}function f(e){return!(t.params.mousewheel.thresholdDelta&&e.delta<t.params.mousewheel.thresholdDelta)&&(!(t.params.mousewheel.thresholdTime&&o()-p<t.params.mousewheel.thresholdTime)&&(e.delta>=6&&o()-p<60||(e.direction<0?t.isEnd&&!t.params.loop||t.animating||(t.slideNext(),i("scroll",e.raw)):t.isBeginning&&!t.params.loop||t.animating||(t.slidePrev(),i("scroll",e.raw)),p=(new n.Date).getTime(),!1)))}function g(e){let s=e,a=!0;if(!t.enabled)return;if(e.target.closest(`.${t.params.mousewheel.noMousewheelClass}`))return;const r=t.params.mousewheel;t.params.cssMode&&s.preventDefault();let n=t.el;"container"!==t.params.mousewheel.eventsTarget&&(n=document.querySelector(t.params.mousewheel.eventsTarget));const p=n&&n.contains(s.target);if(!t.mouseEntered&&!p&&!r.releaseOnEdges)return!0;s.originalEvent&&(s=s.originalEvent);let m=0;const h=t.rtlTranslate?-1:1,g=function(e){let t=0,s=0,a=0,i=0;return"detail"in e&&(s=e.detail),"wheelDelta"in e&&(s=-e.wheelDelta/120),"wheelDeltaY"in e&&(s=-e.wheelDeltaY/120),"wheelDeltaX"in e&&(t=-e.wheelDeltaX/120),"axis"in e&&e.axis===e.HORIZONTAL_AXIS&&(t=s,s=0),a=10*t,i=10*s,"deltaY"in e&&(i=e.deltaY),"deltaX"in e&&(a=e.deltaX),e.shiftKey&&!a&&(a=i,i=0),(a||i)&&e.deltaMode&&(1===e.deltaMode?(a*=40,i*=40):(a*=800,i*=800)),a&&!t&&(t=a<1?-1:1),i&&!s&&(s=i<1?-1:1),{spinX:t,spinY:s,pixelX:a,pixelY:i}}(s);if(r.forceToAxis)if(t.isHorizontal()){if(!(Math.abs(g.pixelX)>Math.abs(g.pixelY)))return!0;m=-g.pixelX*h}else{if(!(Math.abs(g.pixelY)>Math.abs(g.pixelX)))return!0;m=-g.pixelY}else m=Math.abs(g.pixelX)>Math.abs(g.pixelY)?-g.pixelX*h:-g.pixelY;if(0===m)return!0;r.invert&&(m=-m);let v=t.getTranslate()+m*r.sensitivity;if(v>=t.minTranslate()&&(v=t.minTranslate()),v<=t.maxTranslate()&&(v=t.maxTranslate()),a=!!t.params.loop||!(v===t.minTranslate()||v===t.maxTranslate()),a&&t.params.nested&&s.stopPropagation(),t.params.freeMode&&t.params.freeMode.enabled){const e={time:o(),delta:Math.abs(m),direction:Math.sign(m)},a=c&&e.time<c.time+500&&e.delta<=c.delta&&e.direction===c.direction;if(!a){c=void 0;let n=t.getTranslate()+m*r.sensitivity;const o=t.isBeginning,p=t.isEnd;if(n>=t.minTranslate()&&(n=t.minTranslate()),n<=t.maxTranslate()&&(n=t.maxTranslate()),t.setTransition(0),t.setTranslate(n),t.updateProgress(),t.updateActiveIndex(),t.updateSlidesClasses(),(!o&&t.isBeginning||!p&&t.isEnd)&&t.updateSlidesClasses(),t.params.loop&&t.loopFix({direction:e.direction<0?"next":"prev",byMousewheel:!0}),t.params.freeMode.sticky){clearTimeout(d),d=void 0,u.length>=15&&u.shift();const s=u.length?u[u.length-1]:void 0,a=u[0];if(u.push(e),s&&(e.delta>s.delta||e.direction!==s.direction))u.splice(0);else if(u.length>=15&&e.time-a.time<500&&a.delta-e.delta>=1&&e.delta<=6){const s=m>0?.8:.2;c=e,u.splice(0),d=l((()=>{!t.destroyed&&t.params&&t.slideToClosest(t.params.speed,!0,void 0,s)}),0)}d||(d=l((()=>{if(t.destroyed||!t.params)return;c=e,u.splice(0),t.slideToClosest(t.params.speed,!0,void 0,.5)}),500))}if(a||i("scroll",s),t.params.autoplay&&t.params.autoplayDisableOnInteraction&&t.autoplay.stop(),r.releaseOnEdges&&(n===t.minTranslate()||n===t.maxTranslate()))return!0}}else{const s={time:o(),delta:Math.abs(m),direction:Math.sign(m),raw:e};u.length>=2&&u.shift();const a=u.length?u[u.length-1]:void 0;if(u.push(s),a?(s.direction!==a.direction||s.delta>a.delta||s.time>a.time+150)&&f(s):f(s),function(e){const s=t.params.mousewheel;if(e.direction<0){if(t.isEnd&&!t.params.loop&&s.releaseOnEdges)return!0}else if(t.isBeginning&&!t.params.loop&&s.releaseOnEdges)return!0;return!1}(s))return!0}return s.preventDefault?s.preventDefault():s.returnValue=!1,!1}function v(e){let s=t.el;"container"!==t.params.mousewheel.eventsTarget&&(s=document.querySelector(t.params.mousewheel.eventsTarget)),s[e]("mouseenter",m),s[e]("mouseleave",h),s[e]("wheel",g)}function w(){return t.params.cssMode?(t.wrapperEl.removeEventListener("wheel",g),!0):!t.mousewheel.enabled&&(v("addEventListener"),t.mousewheel.enabled=!0,!0)}function b(){return t.params.cssMode?(t.wrapperEl.addEventListener(event,g),!0):!!t.mousewheel.enabled&&(v("removeEventListener"),t.mousewheel.enabled=!1,!0)}a("init",(()=>{!t.params.mousewheel.enabled&&t.params.cssMode&&b(),t.params.mousewheel.enabled&&w()})),a("destroy",(()=>{t.params.cssMode&&w(),t.mousewheel.enabled&&b()})),Object.assign(t.mousewheel,{enable:w,disable:b})},function(e){let{swiper:t,extendParams:s,on:a,emit:i}=e;function r(e){let s;return e&&"string"==typeof e&&t.isElement&&(s=t.el.querySelector(e)||t.hostEl.querySelector(e),s)?s:(e&&("string"==typeof e&&(s=[...document.querySelectorAll(e)]),t.params.uniqueNavElements&&"string"==typeof e&&s&&s.length>1&&1===t.el.querySelectorAll(e).length?s=t.el.querySelector(e):s&&1===s.length&&(s=s[0])),e&&!s?e:s)}function n(e,s){const a=t.params.navigation;(e=T(e)).forEach((e=>{e&&(e.classList[s?"add":"remove"](...a.disabledClass.split(" ")),"BUTTON"===e.tagName&&(e.disabled=s),t.params.watchOverflow&&t.enabled&&e.classList[t.isLocked?"add":"remove"](a.lockClass))}))}function l(){const{nextEl:e,prevEl:s}=t.navigation;if(t.params.loop)return n(s,!1),void n(e,!1);n(s,t.isBeginning&&!t.params.rewind),n(e,t.isEnd&&!t.params.rewind)}function o(e){e.preventDefault(),(!t.isBeginning||t.params.loop||t.params.rewind)&&(t.slidePrev(),i("navigationPrev"))}function d(e){e.preventDefault(),(!t.isEnd||t.params.loop||t.params.rewind)&&(t.slideNext(),i("navigationNext"))}function c(){const e=t.params.navigation;if(t.params.navigation=re(t,t.originalParams.navigation,t.params.navigation,{nextEl:"swiper-button-next",prevEl:"swiper-button-prev"}),!e.nextEl&&!e.prevEl)return;let s=r(e.nextEl),a=r(e.prevEl);Object.assign(t.navigation,{nextEl:s,prevEl:a}),s=T(s),a=T(a);const i=(s,a)=>{s&&s.addEventListener("click","next"===a?d:o),!t.enabled&&s&&s.classList.add(...e.lockClass.split(" "))};s.forEach((e=>i(e,"next"))),a.forEach((e=>i(e,"prev")))}function p(){let{nextEl:e,prevEl:s}=t.navigation;e=T(e),s=T(s);const a=(e,s)=>{e.removeEventListener("click","next"===s?d:o),e.classList.remove(...t.params.navigation.disabledClass.split(" "))};e.forEach((e=>a(e,"next"))),s.forEach((e=>a(e,"prev")))}s({navigation:{nextEl:null,prevEl:null,hideOnClick:!1,disabledClass:"swiper-button-disabled",hiddenClass:"swiper-button-hidden",lockClass:"swiper-button-lock",navigationDisabledClass:"swiper-navigation-disabled"}}),t.navigation={nextEl:null,prevEl:null},a("init",(()=>{!1===t.params.navigation.enabled?u():(c(),l())})),a("toEdge fromEdge lock unlock",(()=>{l()})),a("destroy",(()=>{p()})),a("enable disable",(()=>{let{nextEl:e,prevEl:s}=t.navigation;e=T(e),s=T(s),t.enabled?l():[...e,...s].filter((e=>!!e)).forEach((e=>e.classList.add(t.params.navigation.lockClass)))})),a("click",((e,s)=>{let{nextEl:a,prevEl:r}=t.navigation;a=T(a),r=T(r);const n=s.target;let l=r.includes(n)||a.includes(n);if(t.isElement&&!l){const e=s.path||s.composedPath&&s.composedPath();e&&(l=e.find((e=>a.includes(e)||r.includes(e))))}if(t.params.navigation.hideOnClick&&!l){if(t.pagination&&t.params.pagination&&t.params.pagination.clickable&&(t.pagination.el===n||t.pagination.el.contains(n)))return;let e;a.length?e=a[0].classList.contains(t.params.navigation.hiddenClass):r.length&&(e=r[0].classList.contains(t.params.navigation.hiddenClass)),i(!0===e?"navigationShow":"navigationHide"),[...a,...r].filter((e=>!!e)).forEach((e=>e.classList.toggle(t.params.navigation.hiddenClass)))}}));const u=()=>{t.el.classList.add(...t.params.navigation.navigationDisabledClass.split(" ")),p()};Object.assign(t.navigation,{enable:()=>{t.el.classList.remove(...t.params.navigation.navigationDisabledClass.split(" ")),c(),l()},disable:u,update:l,init:c,destroy:p})},function(e){let{swiper:t,extendParams:s,on:a,emit:i}=e;const r="swiper-pagination";let n;s({pagination:{el:null,bulletElement:"span",clickable:!1,hideOnClick:!1,renderBullet:null,renderProgressbar:null,renderFraction:null,renderCustom:null,progressbarOpposite:!1,type:"bullets",dynamicBullets:!1,dynamicMainBullets:1,formatFractionCurrent:e=>e,formatFractionTotal:e=>e,bulletClass:`${r}-bullet`,bulletActiveClass:`${r}-bullet-active`,modifierClass:`${r}-`,currentClass:`${r}-current`,totalClass:`${r}-total`,hiddenClass:`${r}-hidden`,progressbarFillClass:`${r}-progressbar-fill`,progressbarOppositeClass:`${r}-progressbar-opposite`,clickableClass:`${r}-clickable`,lockClass:`${r}-lock`,horizontalClass:`${r}-horizontal`,verticalClass:`${r}-vertical`,paginationDisabledClass:`${r}-disabled`}}),t.pagination={el:null,bullets:[]};let l=0;function o(){return!t.params.pagination.el||!t.pagination.el||Array.isArray(t.pagination.el)&&0===t.pagination.el.length}function d(e,s){const{bulletActiveClass:a}=t.params.pagination;e&&(e=e[("prev"===s?"previous":"next")+"ElementSibling"])&&(e.classList.add(`${a}-${s}`),(e=e[("prev"===s?"previous":"next")+"ElementSibling"])&&e.classList.add(`${a}-${s}-${s}`))}function c(e){const s=e.target.closest(ne(t.params.pagination.bulletClass));if(!s)return;e.preventDefault();const a=y(s)*t.params.slidesPerGroup;if(t.params.loop){if(t.realIndex===a)return;const e=(i=t.realIndex,r=a,n=t.slides.length,(r%=n)==1+(i%=n)?"next":r===i-1?"previous":void 0);"next"===e?t.slideNext():"previous"===e?t.slidePrev():t.slideToLoop(a)}else t.slideTo(a);var i,r,n}function p(){const e=t.rtl,s=t.params.pagination;if(o())return;let a,r,c=t.pagination.el;c=T(c);const p=t.virtual&&t.params.virtual.enabled?t.virtual.slides.length:t.slides.length,u=t.params.loop?Math.ceil(p/t.params.slidesPerGroup):t.snapGrid.length;if(t.params.loop?(r=t.previousRealIndex||0,a=t.params.slidesPerGroup>1?Math.floor(t.realIndex/t.params.slidesPerGroup):t.realIndex):void 0!==t.snapIndex?(a=t.snapIndex,r=t.previousSnapIndex):(r=t.previousIndex||0,a=t.activeIndex||0),"bullets"===s.type&&t.pagination.bullets&&t.pagination.bullets.length>0){const i=t.pagination.bullets;let o,p,u;if(s.dynamicBullets&&(n=S(i[0],t.isHorizontal()?"width":"height",!0),c.forEach((e=>{e.style[t.isHorizontal()?"width":"height"]=n*(s.dynamicMainBullets+4)+"px"})),s.dynamicMainBullets>1&&void 0!==r&&(l+=a-(r||0),l>s.dynamicMainBullets-1?l=s.dynamicMainBullets-1:l<0&&(l=0)),o=Math.max(a-l,0),p=o+(Math.min(i.length,s.dynamicMainBullets)-1),u=(p+o)/2),i.forEach((e=>{const t=[...["","-next","-next-next","-prev","-prev-prev","-main"].map((e=>`${s.bulletActiveClass}${e}`))].map((e=>"string"==typeof e&&e.includes(" ")?e.split(" "):e)).flat();e.classList.remove(...t)})),c.length>1)i.forEach((e=>{const i=y(e);i===a?e.classList.add(...s.bulletActiveClass.split(" ")):t.isElement&&e.setAttribute("part","bullet"),s.dynamicBullets&&(i>=o&&i<=p&&e.classList.add(...`${s.bulletActiveClass}-main`.split(" ")),i===o&&d(e,"prev"),i===p&&d(e,"next"))}));else{const e=i[a];if(e&&e.classList.add(...s.bulletActiveClass.split(" ")),t.isElement&&i.forEach(((e,t)=>{e.setAttribute("part",t===a?"bullet-active":"bullet")})),s.dynamicBullets){const e=i[o],t=i[p];for(let e=o;e<=p;e+=1)i[e]&&i[e].classList.add(...`${s.bulletActiveClass}-main`.split(" "));d(e,"prev"),d(t,"next")}}if(s.dynamicBullets){const a=Math.min(i.length,s.dynamicMainBullets+4),r=(n*a-n)/2-u*n,l=e?"right":"left";i.forEach((e=>{e.style[t.isHorizontal()?l:"top"]=`${r}px`}))}}c.forEach(((e,r)=>{if("fraction"===s.type&&(e.querySelectorAll(ne(s.currentClass)).forEach((e=>{e.textContent=s.formatFractionCurrent(a+1)})),e.querySelectorAll(ne(s.totalClass)).forEach((e=>{e.textContent=s.formatFractionTotal(u)}))),"progressbar"===s.type){let i;i=s.progressbarOpposite?t.isHorizontal()?"vertical":"horizontal":t.isHorizontal()?"horizontal":"vertical";const r=(a+1)/u;let n=1,l=1;"horizontal"===i?n=r:l=r,e.querySelectorAll(ne(s.progressbarFillClass)).forEach((e=>{e.style.transform=`translate3d(0,0,0) scaleX(${n}) scaleY(${l})`,e.style.transitionDuration=`${t.params.speed}ms`}))}"custom"===s.type&&s.renderCustom?(e.innerHTML=s.renderCustom(t,a+1,u),0===r&&i("paginationRender",e)):(0===r&&i("paginationRender",e),i("paginationUpdate",e)),t.params.watchOverflow&&t.enabled&&e.classList[t.isLocked?"add":"remove"](s.lockClass)}))}function u(){const e=t.params.pagination;if(o())return;const s=t.virtual&&t.params.virtual.enabled?t.virtual.slides.length:t.grid&&t.params.grid.rows>1?t.slides.length/Math.ceil(t.params.grid.rows):t.slides.length;let a=t.pagination.el;a=T(a);let r="";if("bullets"===e.type){let a=t.params.loop?Math.ceil(s/t.params.slidesPerGroup):t.snapGrid.length;t.params.freeMode&&t.params.freeMode.enabled&&a>s&&(a=s);for(let s=0;s<a;s+=1)e.renderBullet?r+=e.renderBullet.call(t,s,e.bulletClass):r+=`<${e.bulletElement} ${t.isElement?'part="bullet"':""} class="${e.bulletClass}"></${e.bulletElement}>`}"fraction"===e.type&&(r=e.renderFraction?e.renderFraction.call(t,e.currentClass,e.totalClass):`<span class="${e.currentClass}"></span> / <span class="${e.totalClass}"></span>`),"progressbar"===e.type&&(r=e.renderProgressbar?e.renderProgressbar.call(t,e.progressbarFillClass):`<span class="${e.progressbarFillClass}"></span>`),t.pagination.bullets=[],a.forEach((s=>{"custom"!==e.type&&(s.innerHTML=r||""),"bullets"===e.type&&t.pagination.bullets.push(...s.querySelectorAll(ne(e.bulletClass)))})),"custom"!==e.type&&i("paginationRender",a[0])}function m(){t.params.pagination=re(t,t.originalParams.pagination,t.params.pagination,{el:"swiper-pagination"});const e=t.params.pagination;if(!e.el)return;let s;"string"==typeof e.el&&t.isElement&&(s=t.el.querySelector(e.el)),s||"string"!=typeof e.el||(s=[...document.querySelectorAll(e.el)]),s||(s=e.el),s&&0!==s.length&&(t.params.uniqueNavElements&&"string"==typeof e.el&&Array.isArray(s)&&s.length>1&&(s=[...t.el.querySelectorAll(e.el)],s.length>1&&(s=s.filter((e=>E(e,".swiper")[0]===t.el))[0])),Array.isArray(s)&&1===s.length&&(s=s[0]),Object.assign(t.pagination,{el:s}),s=T(s),s.forEach((s=>{"bullets"===e.type&&e.clickable&&s.classList.add(...(e.clickableClass||"").split(" ")),s.classList.add(e.modifierClass+e.type),s.classList.add(t.isHorizontal()?e.horizontalClass:e.verticalClass),"bullets"===e.type&&e.dynamicBullets&&(s.classList.add(`${e.modifierClass}${e.type}-dynamic`),l=0,e.dynamicMainBullets<1&&(e.dynamicMainBullets=1)),"progressbar"===e.type&&e.progressbarOpposite&&s.classList.add(e.progressbarOppositeClass),e.clickable&&s.addEventListener("click",c),t.enabled||s.classList.add(e.lockClass)})))}function h(){const e=t.params.pagination;if(o())return;let s=t.pagination.el;s&&(s=T(s),s.forEach((s=>{s.classList.remove(e.hiddenClass),s.classList.remove(e.modifierClass+e.type),s.classList.remove(t.isHorizontal()?e.horizontalClass:e.verticalClass),e.clickable&&(s.classList.remove(...(e.clickableClass||"").split(" ")),s.removeEventListener("click",c))}))),t.pagination.bullets&&t.pagination.bullets.forEach((t=>t.classList.remove(...e.bulletActiveClass.split(" "))))}a("changeDirection",(()=>{if(!t.pagination||!t.pagination.el)return;const e=t.params.pagination;let{el:s}=t.pagination;s=T(s),s.forEach((s=>{s.classList.remove(e.horizontalClass,e.verticalClass),s.classList.add(t.isHorizontal()?e.horizontalClass:e.verticalClass)}))})),a("init",(()=>{!1===t.params.pagination.enabled?f():(m(),u(),p())})),a("activeIndexChange",(()=>{void 0===t.snapIndex&&p()})),a("snapIndexChange",(()=>{p()})),a("snapGridLengthChange",(()=>{u(),p()})),a("destroy",(()=>{h()})),a("enable disable",(()=>{let{el:e}=t.pagination;e&&(e=T(e),e.forEach((e=>e.classList[t.enabled?"remove":"add"](t.params.pagination.lockClass))))})),a("lock unlock",(()=>{p()})),a("click",((e,s)=>{const a=s.target,r=T(t.pagination.el);if(t.params.pagination.el&&t.params.pagination.hideOnClick&&r&&r.length>0&&!a.classList.contains(t.params.pagination.bulletClass)){if(t.navigation&&(t.navigation.nextEl&&a===t.navigation.nextEl||t.navigation.prevEl&&a===t.navigation.prevEl))return;const e=r[0].classList.contains(t.params.pagination.hiddenClass);i(!0===e?"paginationShow":"paginationHide"),r.forEach((e=>e.classList.toggle(t.params.pagination.hiddenClass)))}}));const f=()=>{t.el.classList.add(t.params.pagination.paginationDisabledClass);let{el:e}=t.pagination;e&&(e=T(e),e.forEach((e=>e.classList.add(t.params.pagination.paginationDisabledClass)))),h()};Object.assign(t.pagination,{enable:()=>{t.el.classList.remove(t.params.pagination.paginationDisabledClass);let{el:e}=t.pagination;e&&(e=T(e),e.forEach((e=>e.classList.remove(t.params.pagination.paginationDisabledClass)))),m(),u(),p()},disable:f,render:u,update:p,init:m,destroy:h})},function(e){let{swiper:t,extendParams:s,on:i,emit:r}=e;const o=a();let d,c,p,u,m=!1,h=null,f=null;function g(){if(!t.params.scrollbar.el||!t.scrollbar.el)return;const{scrollbar:e,rtlTranslate:s}=t,{dragEl:a,el:i}=e,r=t.params.scrollbar,n=t.params.loop?t.progressLoop:t.progress;let l=c,o=(p-c)*n;s?(o=-o,o>0?(l=c-o,o=0):-o+c>p&&(l=p+o)):o<0?(l=c+o,o=0):o+c>p&&(l=p-o),t.isHorizontal()?(a.style.transform=`translate3d(${o}px, 0, 0)`,a.style.width=`${l}px`):(a.style.transform=`translate3d(0px, ${o}px, 0)`,a.style.height=`${l}px`),r.hide&&(clearTimeout(h),i.style.opacity=1,h=setTimeout((()=>{i.style.opacity=0,i.style.transitionDuration="400ms"}),1e3))}function b(){if(!t.params.scrollbar.el||!t.scrollbar.el)return;const{scrollbar:e}=t,{dragEl:s,el:a}=e;s.style.width="",s.style.height="",p=t.isHorizontal()?a.offsetWidth:a.offsetHeight,u=t.size/(t.virtualSize+t.params.slidesOffsetBefore-(t.params.centeredSlides?t.snapGrid[0]:0)),c="auto"===t.params.scrollbar.dragSize?p*u:parseInt(t.params.scrollbar.dragSize,10),t.isHorizontal()?s.style.width=`${c}px`:s.style.height=`${c}px`,a.style.display=u>=1?"none":"",t.params.scrollbar.hide&&(a.style.opacity=0),t.params.watchOverflow&&t.enabled&&e.el.classList[t.isLocked?"add":"remove"](t.params.scrollbar.lockClass)}function y(e){return t.isHorizontal()?e.clientX:e.clientY}function E(e){const{scrollbar:s,rtlTranslate:a}=t,{el:i}=s;let r;r=(y(e)-w(i)[t.isHorizontal()?"left":"top"]-(null!==d?d:c/2))/(p-c),r=Math.max(Math.min(r,1),0),a&&(r=1-r);const n=t.minTranslate()+(t.maxTranslate()-t.minTranslate())*r;t.updateProgress(n),t.setTranslate(n),t.updateActiveIndex(),t.updateSlidesClasses()}function x(e){const s=t.params.scrollbar,{scrollbar:a,wrapperEl:i}=t,{el:n,dragEl:l}=a;m=!0,d=e.target===l?y(e)-e.target.getBoundingClientRect()[t.isHorizontal()?"left":"top"]:null,e.preventDefault(),e.stopPropagation(),i.style.transitionDuration="100ms",l.style.transitionDuration="100ms",E(e),clearTimeout(f),n.style.transitionDuration="0ms",s.hide&&(n.style.opacity=1),t.params.cssMode&&(t.wrapperEl.style["scroll-snap-type"]="none"),r("scrollbarDragStart",e)}function S(e){const{scrollbar:s,wrapperEl:a}=t,{el:i,dragEl:n}=s;m&&(e.preventDefault&&e.cancelable?e.preventDefault():e.returnValue=!1,E(e),a.style.transitionDuration="0ms",i.style.transitionDuration="0ms",n.style.transitionDuration="0ms",r("scrollbarDragMove",e))}function M(e){const s=t.params.scrollbar,{scrollbar:a,wrapperEl:i}=t,{el:n}=a;m&&(m=!1,t.params.cssMode&&(t.wrapperEl.style["scroll-snap-type"]="",i.style.transitionDuration=""),s.hide&&(clearTimeout(f),f=l((()=>{n.style.opacity=0,n.style.transitionDuration="400ms"}),1e3)),r("scrollbarDragEnd",e),s.snapOnRelease&&t.slideToClosest())}function C(e){const{scrollbar:s,params:a}=t,i=s.el;if(!i)return;const r=i,n=!!a.passiveListeners&&{passive:!1,capture:!1},l=!!a.passiveListeners&&{passive:!0,capture:!1};if(!r)return;const d="on"===e?"addEventListener":"removeEventListener";r[d]("pointerdown",x,n),o[d]("pointermove",S,n),o[d]("pointerup",M,l)}function P(){const{scrollbar:e,el:s}=t;t.params.scrollbar=re(t,t.originalParams.scrollbar,t.params.scrollbar,{el:"swiper-scrollbar"});const a=t.params.scrollbar;if(!a.el)return;let i,r;if("string"==typeof a.el&&t.isElement&&(i=t.el.querySelector(a.el)),i||"string"!=typeof a.el)i||(i=a.el);else if(i=o.querySelectorAll(a.el),!i.length)return;t.params.uniqueNavElements&&"string"==typeof a.el&&i.length>1&&1===s.querySelectorAll(a.el).length&&(i=s.querySelector(a.el)),i.length>0&&(i=i[0]),i.classList.add(t.isHorizontal()?a.horizontalClass:a.verticalClass),i&&(r=i.querySelector(ne(t.params.scrollbar.dragClass)),r||(r=v("div",t.params.scrollbar.dragClass),i.append(r))),Object.assign(e,{el:i,dragEl:r}),a.draggable&&t.params.scrollbar.el&&t.scrollbar.el&&C("on"),i&&i.classList[t.enabled?"remove":"add"](...n(t.params.scrollbar.lockClass))}function L(){const e=t.params.scrollbar,s=t.scrollbar.el;s&&s.classList.remove(...n(t.isHorizontal()?e.horizontalClass:e.verticalClass)),t.params.scrollbar.el&&t.scrollbar.el&&C("off")}s({scrollbar:{el:null,dragSize:"auto",hide:!1,draggable:!1,snapOnRelease:!0,lockClass:"swiper-scrollbar-lock",dragClass:"swiper-scrollbar-drag",scrollbarDisabledClass:"swiper-scrollbar-disabled",horizontalClass:"swiper-scrollbar-horizontal",verticalClass:"swiper-scrollbar-vertical"}}),t.scrollbar={el:null,dragEl:null},i("changeDirection",(()=>{if(!t.scrollbar||!t.scrollbar.el)return;const e=t.params.scrollbar;let{el:s}=t.scrollbar;s=T(s),s.forEach((s=>{s.classList.remove(e.horizontalClass,e.verticalClass),s.classList.add(t.isHorizontal()?e.horizontalClass:e.verticalClass)}))})),i("init",(()=>{!1===t.params.scrollbar.enabled?I():(P(),b(),g())})),i("update resize observerUpdate lock unlock changeDirection",(()=>{b()})),i("setTranslate",(()=>{g()})),i("setTransition",((e,s)=>{!function(e){t.params.scrollbar.el&&t.scrollbar.el&&(t.scrollbar.dragEl.style.transitionDuration=`${e}ms`)}(s)})),i("enable disable",(()=>{const{el:e}=t.scrollbar;e&&e.classList[t.enabled?"remove":"add"](...n(t.params.scrollbar.lockClass))})),i("destroy",(()=>{L()}));const I=()=>{t.el.classList.add(...n(t.params.scrollbar.scrollbarDisabledClass)),t.scrollbar.el&&t.scrollbar.el.classList.add(...n(t.params.scrollbar.scrollbarDisabledClass)),L()};Object.assign(t.scrollbar,{enable:()=>{t.el.classList.remove(...n(t.params.scrollbar.scrollbarDisabledClass)),t.scrollbar.el&&t.scrollbar.el.classList.remove(...n(t.params.scrollbar.scrollbarDisabledClass)),P(),b(),g()},disable:I,updateSize:b,setTranslate:g,init:P,destroy:L})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({parallax:{enabled:!1}});const i="[data-swiper-parallax], [data-swiper-parallax-x], [data-swiper-parallax-y], [data-swiper-parallax-opacity], [data-swiper-parallax-scale]",r=(e,s)=>{const{rtl:a}=t,i=a?-1:1,r=e.getAttribute("data-swiper-parallax")||"0";let n=e.getAttribute("data-swiper-parallax-x"),l=e.getAttribute("data-swiper-parallax-y");const o=e.getAttribute("data-swiper-parallax-scale"),d=e.getAttribute("data-swiper-parallax-opacity"),c=e.getAttribute("data-swiper-parallax-rotate");if(n||l?(n=n||"0",l=l||"0"):t.isHorizontal()?(n=r,l="0"):(l=r,n="0"),n=n.indexOf("%")>=0?parseInt(n,10)*s*i+"%":n*s*i+"px",l=l.indexOf("%")>=0?parseInt(l,10)*s+"%":l*s+"px",null!=d){const t=d-(d-1)*(1-Math.abs(s));e.style.opacity=t}let p=`translate3d(${n}, ${l}, 0px)`;if(null!=o){p+=` scale(${o-(o-1)*(1-Math.abs(s))})`}if(c&&null!=c){p+=` rotate(${c*s*-1}deg)`}e.style.transform=p},n=()=>{const{el:e,slides:s,progress:a,snapGrid:n,isElement:l}=t,o=f(e,i);t.isElement&&o.push(...f(t.hostEl,i)),o.forEach((e=>{r(e,a)})),s.forEach(((e,s)=>{let l=e.progress;t.params.slidesPerGroup>1&&"auto"!==t.params.slidesPerView&&(l+=Math.ceil(s/2)-a*(n.length-1)),l=Math.min(Math.max(l,-1),1),e.querySelectorAll(`${i}, [data-swiper-parallax-rotate]`).forEach((e=>{r(e,l)}))}))};a("beforeInit",(()=>{t.params.parallax.enabled&&(t.params.watchSlidesProgress=!0,t.originalParams.watchSlidesProgress=!0)})),a("init",(()=>{t.params.parallax.enabled&&n()})),a("setTranslate",(()=>{t.params.parallax.enabled&&n()})),a("setTransition",((e,s)=>{t.params.parallax.enabled&&function(e){void 0===e&&(e=t.params.speed);const{el:s,hostEl:a}=t,r=[...s.querySelectorAll(i)];t.isElement&&r.push(...a.querySelectorAll(i)),r.forEach((t=>{let s=parseInt(t.getAttribute("data-swiper-parallax-duration"),10)||e;0===e&&(s=0),t.style.transitionDuration=`${s}ms`}))}(s)}))},function(e){let{swiper:t,extendParams:s,on:a,emit:i}=e;const n=r();s({zoom:{enabled:!1,limitToOriginalSize:!1,maxRatio:3,minRatio:1,toggle:!0,containerClass:"swiper-zoom-container",zoomedSlideClass:"swiper-slide-zoomed"}}),t.zoom={enabled:!1};let l,o,c=1,p=!1;const u=[],m={originX:0,originY:0,slideEl:void 0,slideWidth:void 0,slideHeight:void 0,imageEl:void 0,imageWrapEl:void 0,maxRatio:3},h={isTouched:void 0,isMoved:void 0,currentX:void 0,currentY:void 0,minX:void 0,minY:void 0,maxX:void 0,maxY:void 0,width:void 0,height:void 0,startX:void 0,startY:void 0,touchesStart:{},touchesCurrent:{}},g={x:void 0,y:void 0,prevPositionX:void 0,prevPositionY:void 0,prevTime:void 0};let v,b=1;function y(){if(u.length<2)return 1;const e=u[0].pageX,t=u[0].pageY,s=u[1].pageX,a=u[1].pageY;return Math.sqrt((s-e)**2+(a-t)**2)}function x(){const e=t.params.zoom,s=m.imageWrapEl.getAttribute("data-swiper-zoom")||e.maxRatio;if(e.limitToOriginalSize&&m.imageEl&&m.imageEl.naturalWidth){const e=m.imageEl.naturalWidth/m.imageEl.offsetWidth;return Math.min(e,s)}return s}function S(e){const s=t.isElement?"swiper-slide":`.${t.params.slideClass}`;return!!e.target.matches(s)||t.slides.filter((t=>t.contains(e.target))).length>0}function T(e){if("mouse"===e.pointerType&&u.splice(0,u.length),!S(e))return;const s=t.params.zoom;if(l=!1,o=!1,u.push(e),!(u.length<2)){if(l=!0,m.scaleStart=y(),!m.slideEl){m.slideEl=e.target.closest(`.${t.params.slideClass}, swiper-slide`),m.slideEl||(m.slideEl=t.slides[t.activeIndex]);let a=m.slideEl.querySelector(`.${s.containerClass}`);if(a&&(a=a.querySelectorAll("picture, img, svg, canvas, .swiper-zoom-target")[0]),m.imageEl=a,m.imageWrapEl=a?E(m.imageEl,`.${s.containerClass}`)[0]:void 0,!m.imageWrapEl)return void(m.imageEl=void 0);m.maxRatio=x()}if(m.imageEl){const[e,t]=function(){if(u.length<2)return{x:null,y:null};const e=m.imageEl.getBoundingClientRect();return[(u[0].pageX+(u[1].pageX-u[0].pageX)/2-e.x-n.scrollX)/c,(u[0].pageY+(u[1].pageY-u[0].pageY)/2-e.y-n.scrollY)/c]}();m.originX=e,m.originY=t,m.imageEl.style.transitionDuration="0ms"}p=!0}}function M(e){if(!S(e))return;const s=t.params.zoom,a=t.zoom,i=u.findIndex((t=>t.pointerId===e.pointerId));i>=0&&(u[i]=e),u.length<2||(o=!0,m.scaleMove=y(),m.imageEl&&(a.scale=m.scaleMove/m.scaleStart*c,a.scale>m.maxRatio&&(a.scale=m.maxRatio-1+(a.scale-m.maxRatio+1)**.5),a.scale<s.minRatio&&(a.scale=s.minRatio+1-(s.minRatio-a.scale+1)**.5),m.imageEl.style.transform=`translate3d(0,0,0) scale(${a.scale})`))}function C(e){if(!S(e))return;if("mouse"===e.pointerType&&"pointerout"===e.type)return;const s=t.params.zoom,a=t.zoom,i=u.findIndex((t=>t.pointerId===e.pointerId));i>=0&&u.splice(i,1),l&&o&&(l=!1,o=!1,m.imageEl&&(a.scale=Math.max(Math.min(a.scale,m.maxRatio),s.minRatio),m.imageEl.style.transitionDuration=`${t.params.speed}ms`,m.imageEl.style.transform=`translate3d(0,0,0) scale(${a.scale})`,c=a.scale,p=!1,a.scale>1&&m.slideEl?m.slideEl.classList.add(`${s.zoomedSlideClass}`):a.scale<=1&&m.slideEl&&m.slideEl.classList.remove(`${s.zoomedSlideClass}`),1===a.scale&&(m.originX=0,m.originY=0,m.slideEl=void 0)))}function P(){t.touchEventsData.preventTouchMoveFromPointerMove=!1}function L(e){if(!S(e)||!function(e){const s=`.${t.params.zoom.containerClass}`;return!!e.target.matches(s)||[...t.hostEl.querySelectorAll(s)].filter((t=>t.contains(e.target))).length>0}(e))return;const s=t.zoom;if(!m.imageEl)return;if(!h.isTouched||!m.slideEl)return;h.isMoved||(h.width=m.imageEl.offsetWidth||m.imageEl.clientWidth,h.height=m.imageEl.offsetHeight||m.imageEl.clientHeight,h.startX=d(m.imageWrapEl,"x")||0,h.startY=d(m.imageWrapEl,"y")||0,m.slideWidth=m.slideEl.offsetWidth,m.slideHeight=m.slideEl.offsetHeight,m.imageWrapEl.style.transitionDuration="0ms");const a=h.width*s.scale,i=h.height*s.scale;h.minX=Math.min(m.slideWidth/2-a/2,0),h.maxX=-h.minX,h.minY=Math.min(m.slideHeight/2-i/2,0),h.maxY=-h.minY,h.touchesCurrent.x=u.length>0?u[0].pageX:e.pageX,h.touchesCurrent.y=u.length>0?u[0].pageY:e.pageY;if(Math.max(Math.abs(h.touchesCurrent.x-h.touchesStart.x),Math.abs(h.touchesCurrent.y-h.touchesStart.y))>5&&(t.allowClick=!1),!h.isMoved&&!p){if(t.isHorizontal()&&(Math.floor(h.minX)===Math.floor(h.startX)&&h.touchesCurrent.x<h.touchesStart.x||Math.floor(h.maxX)===Math.floor(h.startX)&&h.touchesCurrent.x>h.touchesStart.x))return h.isTouched=!1,void P();if(!t.isHorizontal()&&(Math.floor(h.minY)===Math.floor(h.startY)&&h.touchesCurrent.y<h.touchesStart.y||Math.floor(h.maxY)===Math.floor(h.startY)&&h.touchesCurrent.y>h.touchesStart.y))return h.isTouched=!1,void P()}e.cancelable&&e.preventDefault(),e.stopPropagation(),clearTimeout(v),t.touchEventsData.preventTouchMoveFromPointerMove=!0,v=setTimeout((()=>{t.destroyed||P()})),h.isMoved=!0;const r=(s.scale-c)/(m.maxRatio-t.params.zoom.minRatio),{originX:n,originY:l}=m;h.currentX=h.touchesCurrent.x-h.touchesStart.x+h.startX+r*(h.width-2*n),h.currentY=h.touchesCurrent.y-h.touchesStart.y+h.startY+r*(h.height-2*l),h.currentX<h.minX&&(h.currentX=h.minX+1-(h.minX-h.currentX+1)**.8),h.currentX>h.maxX&&(h.currentX=h.maxX-1+(h.currentX-h.maxX+1)**.8),h.currentY<h.minY&&(h.currentY=h.minY+1-(h.minY-h.currentY+1)**.8),h.currentY>h.maxY&&(h.currentY=h.maxY-1+(h.currentY-h.maxY+1)**.8),g.prevPositionX||(g.prevPositionX=h.touchesCurrent.x),g.prevPositionY||(g.prevPositionY=h.touchesCurrent.y),g.prevTime||(g.prevTime=Date.now()),g.x=(h.touchesCurrent.x-g.prevPositionX)/(Date.now()-g.prevTime)/2,g.y=(h.touchesCurrent.y-g.prevPositionY)/(Date.now()-g.prevTime)/2,Math.abs(h.touchesCurrent.x-g.prevPositionX)<2&&(g.x=0),Math.abs(h.touchesCurrent.y-g.prevPositionY)<2&&(g.y=0),g.prevPositionX=h.touchesCurrent.x,g.prevPositionY=h.touchesCurrent.y,g.prevTime=Date.now(),m.imageWrapEl.style.transform=`translate3d(${h.currentX}px, ${h.currentY}px,0)`}function I(){const e=t.zoom;m.slideEl&&t.activeIndex!==t.slides.indexOf(m.slideEl)&&(m.imageEl&&(m.imageEl.style.transform="translate3d(0,0,0) scale(1)"),m.imageWrapEl&&(m.imageWrapEl.style.transform="translate3d(0,0,0)"),m.slideEl.classList.remove(`${t.params.zoom.zoomedSlideClass}`),e.scale=1,c=1,m.slideEl=void 0,m.imageEl=void 0,m.imageWrapEl=void 0,m.originX=0,m.originY=0)}function z(e){const s=t.zoom,a=t.params.zoom;if(!m.slideEl){e&&e.target&&(m.slideEl=e.target.closest(`.${t.params.slideClass}, swiper-slide`)),m.slideEl||(t.params.virtual&&t.params.virtual.enabled&&t.virtual?m.slideEl=f(t.slidesEl,`.${t.params.slideActiveClass}`)[0]:m.slideEl=t.slides[t.activeIndex]);let s=m.slideEl.querySelector(`.${a.containerClass}`);s&&(s=s.querySelectorAll("picture, img, svg, canvas, .swiper-zoom-target")[0]),m.imageEl=s,m.imageWrapEl=s?E(m.imageEl,`.${a.containerClass}`)[0]:void 0}if(!m.imageEl||!m.imageWrapEl)return;let i,r,l,o,d,p,u,g,v,b,y,S,T,M,C,P,L,I;t.params.cssMode&&(t.wrapperEl.style.overflow="hidden",t.wrapperEl.style.touchAction="none"),m.slideEl.classList.add(`${a.zoomedSlideClass}`),void 0===h.touchesStart.x&&e?(i=e.pageX,r=e.pageY):(i=h.touchesStart.x,r=h.touchesStart.y);const z="number"==typeof e?e:null;1===c&&z&&(i=void 0,r=void 0,h.touchesStart.x=void 0,h.touchesStart.y=void 0);const A=x();s.scale=z||A,c=z||A,!e||1===c&&z?(u=0,g=0):(L=m.slideEl.offsetWidth,I=m.slideEl.offsetHeight,l=w(m.slideEl).left+n.scrollX,o=w(m.slideEl).top+n.scrollY,d=l+L/2-i,p=o+I/2-r,v=m.imageEl.offsetWidth||m.imageEl.clientWidth,b=m.imageEl.offsetHeight||m.imageEl.clientHeight,y=v*s.scale,S=b*s.scale,T=Math.min(L/2-y/2,0),M=Math.min(I/2-S/2,0),C=-T,P=-M,u=d*s.scale,g=p*s.scale,u<T&&(u=T),u>C&&(u=C),g<M&&(g=M),g>P&&(g=P)),z&&1===s.scale&&(m.originX=0,m.originY=0),m.imageWrapEl.style.transitionDuration="300ms",m.imageWrapEl.style.transform=`translate3d(${u}px, ${g}px,0)`,m.imageEl.style.transitionDuration="300ms",m.imageEl.style.transform=`translate3d(0,0,0) scale(${s.scale})`}function A(){const e=t.zoom,s=t.params.zoom;if(!m.slideEl){t.params.virtual&&t.params.virtual.enabled&&t.virtual?m.slideEl=f(t.slidesEl,`.${t.params.slideActiveClass}`)[0]:m.slideEl=t.slides[t.activeIndex];let e=m.slideEl.querySelector(`.${s.containerClass}`);e&&(e=e.querySelectorAll("picture, img, svg, canvas, .swiper-zoom-target")[0]),m.imageEl=e,m.imageWrapEl=e?E(m.imageEl,`.${s.containerClass}`)[0]:void 0}m.imageEl&&m.imageWrapEl&&(t.params.cssMode&&(t.wrapperEl.style.overflow="",t.wrapperEl.style.touchAction=""),e.scale=1,c=1,h.touchesStart.x=void 0,h.touchesStart.y=void 0,m.imageWrapEl.style.transitionDuration="300ms",m.imageWrapEl.style.transform="translate3d(0,0,0)",m.imageEl.style.transitionDuration="300ms",m.imageEl.style.transform="translate3d(0,0,0) scale(1)",m.slideEl.classList.remove(`${s.zoomedSlideClass}`),m.slideEl=void 0,m.originX=0,m.originY=0)}function $(e){const s=t.zoom;s.scale&&1!==s.scale?A():z(e)}function k(){return{passiveListener:!!t.params.passiveListeners&&{passive:!0,capture:!1},activeListenerWithCapture:!t.params.passiveListeners||{passive:!1,capture:!0}}}function O(){const e=t.zoom;if(e.enabled)return;e.enabled=!0;const{passiveListener:s,activeListenerWithCapture:a}=k();t.wrapperEl.addEventListener("pointerdown",T,s),t.wrapperEl.addEventListener("pointermove",M,a),["pointerup","pointercancel","pointerout"].forEach((e=>{t.wrapperEl.addEventListener(e,C,s)})),t.wrapperEl.addEventListener("pointermove",L,a)}function D(){const e=t.zoom;if(!e.enabled)return;e.enabled=!1;const{passiveListener:s,activeListenerWithCapture:a}=k();t.wrapperEl.removeEventListener("pointerdown",T,s),t.wrapperEl.removeEventListener("pointermove",M,a),["pointerup","pointercancel","pointerout"].forEach((e=>{t.wrapperEl.removeEventListener(e,C,s)})),t.wrapperEl.removeEventListener("pointermove",L,a)}Object.defineProperty(t.zoom,"scale",{get:()=>b,set(e){if(b!==e){const t=m.imageEl,s=m.slideEl;i("zoomChange",e,t,s)}b=e}}),a("init",(()=>{t.params.zoom.enabled&&O()})),a("destroy",(()=>{D()})),a("touchStart",((e,s)=>{t.zoom.enabled&&function(e){const s=t.device;if(!m.imageEl)return;if(h.isTouched)return;s.android&&e.cancelable&&e.preventDefault(),h.isTouched=!0;const a=u.length>0?u[0]:e;h.touchesStart.x=a.pageX,h.touchesStart.y=a.pageY}(s)})),a("touchEnd",((e,s)=>{t.zoom.enabled&&function(){const e=t.zoom;if(!m.imageEl)return;if(!h.isTouched||!h.isMoved)return h.isTouched=!1,void(h.isMoved=!1);h.isTouched=!1,h.isMoved=!1;let s=300,a=300;const i=g.x*s,r=h.currentX+i,n=g.y*a,l=h.currentY+n;0!==g.x&&(s=Math.abs((r-h.currentX)/g.x)),0!==g.y&&(a=Math.abs((l-h.currentY)/g.y));const o=Math.max(s,a);h.currentX=r,h.currentY=l;const d=h.width*e.scale,c=h.height*e.scale;h.minX=Math.min(m.slideWidth/2-d/2,0),h.maxX=-h.minX,h.minY=Math.min(m.slideHeight/2-c/2,0),h.maxY=-h.minY,h.currentX=Math.max(Math.min(h.currentX,h.maxX),h.minX),h.currentY=Math.max(Math.min(h.currentY,h.maxY),h.minY),m.imageWrapEl.style.transitionDuration=`${o}ms`,m.imageWrapEl.style.transform=`translate3d(${h.currentX}px, ${h.currentY}px,0)`}()})),a("doubleTap",((e,s)=>{!t.animating&&t.params.zoom.enabled&&t.zoom.enabled&&t.params.zoom.toggle&&$(s)})),a("transitionEnd",(()=>{t.zoom.enabled&&t.params.zoom.enabled&&I()})),a("slideChange",(()=>{t.zoom.enabled&&t.params.zoom.enabled&&t.params.cssMode&&I()})),Object.assign(t.zoom,{enable:O,disable:D,in:z,out:A,toggle:$})},function(e){let{swiper:t,extendParams:s,on:a}=e;function i(e,t){const s=function(){let e,t,s;return(a,i)=>{for(t=-1,e=a.length;e-t>1;)s=e+t>>1,a[s]<=i?t=s:e=s;return e}}();let a,i;return this.x=e,this.y=t,this.lastIndex=e.length-1,this.interpolate=function(e){return e?(i=s(this.x,e),a=i-1,(e-this.x[a])*(this.y[i]-this.y[a])/(this.x[i]-this.x[a])+this.y[a]):0},this}function r(){t.controller.control&&t.controller.spline&&(t.controller.spline=void 0,delete t.controller.spline)}s({controller:{control:void 0,inverse:!1,by:"slide"}}),t.controller={control:void 0},a("beforeInit",(()=>{if("undefined"!=typeof window&&("string"==typeof t.params.controller.control||t.params.controller.control instanceof HTMLElement)){("string"==typeof t.params.controller.control?[...document.querySelectorAll(t.params.controller.control)]:[t.params.controller.control]).forEach((e=>{if(t.controller.control||(t.controller.control=[]),e&&e.swiper)t.controller.control.push(e.swiper);else if(e){const s=`${t.params.eventsPrefix}init`,a=i=>{t.controller.control.push(i.detail[0]),t.update(),e.removeEventListener(s,a)};e.addEventListener(s,a)}}))}else t.controller.control=t.params.controller.control})),a("update",(()=>{r()})),a("resize",(()=>{r()})),a("observerUpdate",(()=>{r()})),a("setTranslate",((e,s,a)=>{t.controller.control&&!t.controller.control.destroyed&&t.controller.setTranslate(s,a)})),a("setTransition",((e,s,a)=>{t.controller.control&&!t.controller.control.destroyed&&t.controller.setTransition(s,a)})),Object.assign(t.controller,{setTranslate:function(e,s){const a=t.controller.control;let r,n;const l=t.constructor;function o(e){if(e.destroyed)return;const s=t.rtlTranslate?-t.translate:t.translate;"slide"===t.params.controller.by&&(!function(e){t.controller.spline=t.params.loop?new i(t.slidesGrid,e.slidesGrid):new i(t.snapGrid,e.snapGrid)}(e),n=-t.controller.spline.interpolate(-s)),n&&"container"!==t.params.controller.by||(r=(e.maxTranslate()-e.minTranslate())/(t.maxTranslate()-t.minTranslate()),!Number.isNaN(r)&&Number.isFinite(r)||(r=1),n=(s-t.minTranslate())*r+e.minTranslate()),t.params.controller.inverse&&(n=e.maxTranslate()-n),e.updateProgress(n),e.setTranslate(n,t),e.updateActiveIndex(),e.updateSlidesClasses()}if(Array.isArray(a))for(let e=0;e<a.length;e+=1)a[e]!==s&&a[e]instanceof l&&o(a[e]);else a instanceof l&&s!==a&&o(a)},setTransition:function(e,s){const a=t.constructor,i=t.controller.control;let r;function n(s){s.destroyed||(s.setTransition(e,t),0!==e&&(s.transitionStart(),s.params.autoHeight&&l((()=>{s.updateAutoHeight()})),x(s.wrapperEl,(()=>{i&&s.transitionEnd()}))))}if(Array.isArray(i))for(r=0;r<i.length;r+=1)i[r]!==s&&i[r]instanceof a&&n(i[r]);else i instanceof a&&s!==i&&n(i)}})},function(e){let{swiper:t,extendParams:s,on:i}=e;s({a11y:{enabled:!0,notificationClass:"swiper-notification",prevSlideMessage:"Previous slide",nextSlideMessage:"Next slide",firstSlideMessage:"This is the first slide",lastSlideMessage:"This is the last slide",paginationBulletMessage:"Go to slide {{index}}",slideLabelMessage:"{{index}} / {{slidesLength}}",containerMessage:null,containerRoleDescriptionMessage:null,containerRole:null,itemRoleDescriptionMessage:null,slideRole:"group",id:null,scrollOnFocus:!0}}),t.a11y={clicked:!1};let r,n,l=null,o=(new Date).getTime();function d(e){const t=l;0!==t.length&&(t.innerHTML="",t.innerHTML=e)}function c(e){(e=T(e)).forEach((e=>{e.setAttribute("tabIndex","0")}))}function p(e){(e=T(e)).forEach((e=>{e.setAttribute("tabIndex","-1")}))}function u(e,t){(e=T(e)).forEach((e=>{e.setAttribute("role",t)}))}function m(e,t){(e=T(e)).forEach((e=>{e.setAttribute("aria-roledescription",t)}))}function h(e,t){(e=T(e)).forEach((e=>{e.setAttribute("aria-label",t)}))}function f(e){(e=T(e)).forEach((e=>{e.setAttribute("aria-disabled",!0)}))}function g(e){(e=T(e)).forEach((e=>{e.setAttribute("aria-disabled",!1)}))}function w(e){if(13!==e.keyCode&&32!==e.keyCode)return;const s=t.params.a11y,a=e.target;if(!t.pagination||!t.pagination.el||a!==t.pagination.el&&!t.pagination.el.contains(e.target)||e.target.matches(ne(t.params.pagination.bulletClass))){if(t.navigation&&t.navigation.prevEl&&t.navigation.nextEl){const e=T(t.navigation.prevEl);T(t.navigation.nextEl).includes(a)&&(t.isEnd&&!t.params.loop||t.slideNext(),t.isEnd?d(s.lastSlideMessage):d(s.nextSlideMessage)),e.includes(a)&&(t.isBeginning&&!t.params.loop||t.slidePrev(),t.isBeginning?d(s.firstSlideMessage):d(s.prevSlideMessage))}t.pagination&&a.matches(ne(t.params.pagination.bulletClass))&&a.click()}}function b(){return t.pagination&&t.pagination.bullets&&t.pagination.bullets.length}function E(){return b()&&t.params.pagination.clickable}const x=(e,t,s)=>{c(e),"BUTTON"!==e.tagName&&(u(e,"button"),e.addEventListener("keydown",w)),h(e,s),function(e,t){(e=T(e)).forEach((e=>{e.setAttribute("aria-controls",t)}))}(e,t)},S=e=>{n&&n!==e.target&&!n.contains(e.target)&&(r=!0),t.a11y.clicked=!0},M=()=>{r=!1,requestAnimationFrame((()=>{requestAnimationFrame((()=>{t.destroyed||(t.a11y.clicked=!1)}))}))},C=e=>{o=(new Date).getTime()},P=e=>{if(t.a11y.clicked||!t.params.a11y.scrollOnFocus)return;if((new Date).getTime()-o<100)return;const s=e.target.closest(`.${t.params.slideClass}, swiper-slide`);if(!s||!t.slides.includes(s))return;n=s;const a=t.slides.indexOf(s)===t.activeIndex,i=t.params.watchSlidesProgress&&t.visibleSlides&&t.visibleSlides.includes(s);a||i||e.sourceCapabilities&&e.sourceCapabilities.firesTouchEvents||(t.isHorizontal()?t.el.scrollLeft=0:t.el.scrollTop=0,requestAnimationFrame((()=>{r||(t.params.loop?t.slideToLoop(parseInt(s.getAttribute("data-swiper-slide-index")),0):t.slideTo(t.slides.indexOf(s),0),r=!1)})))},L=()=>{const e=t.params.a11y;e.itemRoleDescriptionMessage&&m(t.slides,e.itemRoleDescriptionMessage),e.slideRole&&u(t.slides,e.slideRole);const s=t.slides.length;e.slideLabelMessage&&t.slides.forEach(((a,i)=>{const r=t.params.loop?parseInt(a.getAttribute("data-swiper-slide-index"),10):i;h(a,e.slideLabelMessage.replace(/\{\{index\}\}/,r+1).replace(/\{\{slidesLength\}\}/,s))}))},I=()=>{const e=t.params.a11y;t.el.append(l);const s=t.el;e.containerRoleDescriptionMessage&&m(s,e.containerRoleDescriptionMessage),e.containerMessage&&h(s,e.containerMessage),e.containerRole&&u(s,e.containerRole);const i=t.wrapperEl,r=e.id||i.getAttribute("id")||`swiper-wrapper-${n=16,void 0===n&&(n=16),"x".repeat(n).replace(/x/g,(()=>Math.round(16*Math.random()).toString(16)))}`;var n;const o=t.params.autoplay&&t.params.autoplay.enabled?"off":"polite";var d;d=r,T(i).forEach((e=>{e.setAttribute("id",d)})),function(e,t){(e=T(e)).forEach((e=>{e.setAttribute("aria-live",t)}))}(i,o),L();let{nextEl:c,prevEl:p}=t.navigation?t.navigation:{};if(c=T(c),p=T(p),c&&c.forEach((t=>x(t,r,e.nextSlideMessage))),p&&p.forEach((t=>x(t,r,e.prevSlideMessage))),E()){T(t.pagination.el).forEach((e=>{e.addEventListener("keydown",w)}))}a().addEventListener("visibilitychange",C),t.el.addEventListener("focus",P,!0),t.el.addEventListener("focus",P,!0),t.el.addEventListener("pointerdown",S,!0),t.el.addEventListener("pointerup",M,!0)};i("beforeInit",(()=>{l=v("span",t.params.a11y.notificationClass),l.setAttribute("aria-live","assertive"),l.setAttribute("aria-atomic","true")})),i("afterInit",(()=>{t.params.a11y.enabled&&I()})),i("slidesLengthChange snapGridLengthChange slidesGridLengthChange",(()=>{t.params.a11y.enabled&&L()})),i("fromEdge toEdge afterInit lock unlock",(()=>{t.params.a11y.enabled&&function(){if(t.params.loop||t.params.rewind||!t.navigation)return;const{nextEl:e,prevEl:s}=t.navigation;s&&(t.isBeginning?(f(s),p(s)):(g(s),c(s))),e&&(t.isEnd?(f(e),p(e)):(g(e),c(e)))}()})),i("paginationUpdate",(()=>{t.params.a11y.enabled&&function(){const e=t.params.a11y;b()&&t.pagination.bullets.forEach((s=>{t.params.pagination.clickable&&(c(s),t.params.pagination.renderBullet||(u(s,"button"),h(s,e.paginationBulletMessage.replace(/\{\{index\}\}/,y(s)+1)))),s.matches(ne(t.params.pagination.bulletActiveClass))?s.setAttribute("aria-current","true"):s.removeAttribute("aria-current")}))}()})),i("destroy",(()=>{t.params.a11y.enabled&&function(){l&&l.remove();let{nextEl:e,prevEl:s}=t.navigation?t.navigation:{};e=T(e),s=T(s),e&&e.forEach((e=>e.removeEventListener("keydown",w))),s&&s.forEach((e=>e.removeEventListener("keydown",w))),E()&&T(t.pagination.el).forEach((e=>{e.removeEventListener("keydown",w)}));a().removeEventListener("visibilitychange",C),t.el&&"string"!=typeof t.el&&(t.el.removeEventListener("focus",P,!0),t.el.removeEventListener("pointerdown",S,!0),t.el.removeEventListener("pointerup",M,!0))}()}))},function(e){let{swiper:t,extendParams:s,on:a}=e;s({history:{enabled:!1,root:"",replaceState:!1,key:"slides",keepQuery:!1}});let i=!1,n={};const l=e=>e.toString().replace(/\s+/g,"-").replace(/[^\w-]+/g,"").replace(/--+/g,"-").replace(/^-+/,"").replace(/-+$/,""),o=e=>{const t=r();let s;s=e?new URL(e):t.location;const a=s.pathname.slice(1).split("/").filter((e=>""!==e)),i=a.length;return{key:a[i-2],value:a[i-1]}},d=(e,s)=>{const a=r();if(!i||!t.params.history.enabled)return;let n;n=t.params.url?new URL(t.params.url):a.location;const o=t.virtual&&t.params.virtual.enabled?t.slidesEl.querySelector(`[data-swiper-slide-index="${s}"]`):t.slides[s];let d=l(o.getAttribute("data-history"));if(t.params.history.root.length>0){let s=t.params.history.root;"/"===s[s.length-1]&&(s=s.slice(0,s.length-1)),d=`${s}/${e?`${e}/`:""}${d}`}else n.pathname.includes(e)||(d=`${e?`${e}/`:""}${d}`);t.params.history.keepQuery&&(d+=n.search);const c=a.history.state;c&&c.value===d||(t.params.history.replaceState?a.history.replaceState({value:d},null,d):a.history.pushState({value:d},null,d))},c=(e,s,a)=>{if(s)for(let i=0,r=t.slides.length;i<r;i+=1){const r=t.slides[i];if(l(r.getAttribute("data-history"))===s){const s=t.getSlideIndex(r);t.slideTo(s,e,a)}}else t.slideTo(0,e,a)},p=()=>{n=o(t.params.url),c(t.params.speed,n.value,!1)};a("init",(()=>{t.params.history.enabled&&(()=>{const e=r();if(t.params.history){if(!e.history||!e.history.pushState)return t.params.history.enabled=!1,void(t.params.hashNavigation.enabled=!0);i=!0,n=o(t.params.url),n.key||n.value?(c(0,n.value,t.params.runCallbacksOnInit),t.params.history.replaceState||e.addEventListener("popstate",p)):t.params.history.replaceState||e.addEventListener("popstate",p)}})()})),a("destroy",(()=>{t.params.history.enabled&&(()=>{const e=r();t.params.history.replaceState||e.removeEventListener("popstate",p)})()})),a("transitionEnd _freeModeNoMomentumRelease",(()=>{i&&d(t.params.history.key,t.activeIndex)})),a("slideChange",(()=>{i&&t.params.cssMode&&d(t.params.history.key,t.activeIndex)}))},function(e){let{swiper:t,extendParams:s,emit:i,on:n}=e,l=!1;const o=a(),d=r();s({hashNavigation:{enabled:!1,replaceState:!1,watchState:!1,getSlideIndex(e,s){if(t.virtual&&t.params.virtual.enabled){const e=t.slides.filter((e=>e.getAttribute("data-hash")===s))[0];if(!e)return 0;return parseInt(e.getAttribute("data-swiper-slide-index"),10)}return t.getSlideIndex(f(t.slidesEl,`.${t.params.slideClass}[data-hash="${s}"], swiper-slide[data-hash="${s}"]`)[0])}}});const c=()=>{i("hashChange");const e=o.location.hash.replace("#",""),s=t.virtual&&t.params.virtual.enabled?t.slidesEl.querySelector(`[data-swiper-slide-index="${t.activeIndex}"]`):t.slides[t.activeIndex];if(e!==(s?s.getAttribute("data-hash"):"")){const s=t.params.hashNavigation.getSlideIndex(t,e);if(void 0===s||Number.isNaN(s))return;t.slideTo(s)}},p=()=>{if(!l||!t.params.hashNavigation.enabled)return;const e=t.virtual&&t.params.virtual.enabled?t.slidesEl.querySelector(`[data-swiper-slide-index="${t.activeIndex}"]`):t.slides[t.activeIndex],s=e?e.getAttribute("data-hash")||e.getAttribute("data-history"):"";t.params.hashNavigation.replaceState&&d.history&&d.history.replaceState?(d.history.replaceState(null,null,`#${s}`||""),i("hashSet")):(o.location.hash=s||"",i("hashSet"))};n("init",(()=>{t.params.hashNavigation.enabled&&(()=>{if(!t.params.hashNavigation.enabled||t.params.history&&t.params.history.enabled)return;l=!0;const e=o.location.hash.replace("#","");if(e){const s=0,a=t.params.hashNavigation.getSlideIndex(t,e);t.slideTo(a||0,s,t.params.runCallbacksOnInit,!0)}t.params.hashNavigation.watchState&&d.addEventListener("hashchange",c)})()})),n("destroy",(()=>{t.params.hashNavigation.enabled&&t.params.hashNavigation.watchState&&d.removeEventListener("hashchange",c)})),n("transitionEnd _freeModeNoMomentumRelease",(()=>{l&&p()})),n("slideChange",(()=>{l&&t.params.cssMode&&p()}))},function(e){let t,s,{swiper:i,extendParams:r,on:n,emit:l,params:o}=e;i.autoplay={running:!1,paused:!1,timeLeft:0},r({autoplay:{enabled:!1,delay:3e3,waitForTransition:!0,disableOnInteraction:!1,stopOnLastSlide:!1,reverseDirection:!1,pauseOnMouseEnter:!1}});let d,c,p,u,m,h,f,g,v=o&&o.autoplay?o.autoplay.delay:3e3,w=o&&o.autoplay?o.autoplay.delay:3e3,b=(new Date).getTime();function y(e){i&&!i.destroyed&&i.wrapperEl&&e.target===i.wrapperEl&&(i.wrapperEl.removeEventListener("transitionend",y),g||e.detail&&e.detail.bySwiperTouchMove||C())}const E=()=>{if(i.destroyed||!i.autoplay.running)return;i.autoplay.paused?c=!0:c&&(w=d,c=!1);const e=i.autoplay.paused?d:b+w-(new Date).getTime();i.autoplay.timeLeft=e,l("autoplayTimeLeft",e,e/v),s=requestAnimationFrame((()=>{E()}))},x=e=>{if(i.destroyed||!i.autoplay.running)return;cancelAnimationFrame(s),E();let a=void 0===e?i.params.autoplay.delay:e;v=i.params.autoplay.delay,w=i.params.autoplay.delay;const r=(()=>{let e;if(e=i.virtual&&i.params.virtual.enabled?i.slides.filter((e=>e.classList.contains("swiper-slide-active")))[0]:i.slides[i.activeIndex],!e)return;return parseInt(e.getAttribute("data-swiper-autoplay"),10)})();!Number.isNaN(r)&&r>0&&void 0===e&&(a=r,v=r,w=r),d=a;const n=i.params.speed,o=()=>{i&&!i.destroyed&&(i.params.autoplay.reverseDirection?!i.isBeginning||i.params.loop||i.params.rewind?(i.slidePrev(n,!0,!0),l("autoplay")):i.params.autoplay.stopOnLastSlide||(i.slideTo(i.slides.length-1,n,!0,!0),l("autoplay")):!i.isEnd||i.params.loop||i.params.rewind?(i.slideNext(n,!0,!0),l("autoplay")):i.params.autoplay.stopOnLastSlide||(i.slideTo(0,n,!0,!0),l("autoplay")),i.params.cssMode&&(b=(new Date).getTime(),requestAnimationFrame((()=>{x()}))))};return a>0?(clearTimeout(t),t=setTimeout((()=>{o()}),a)):requestAnimationFrame((()=>{o()})),a},S=()=>{b=(new Date).getTime(),i.autoplay.running=!0,x(),l("autoplayStart")},T=()=>{i.autoplay.running=!1,clearTimeout(t),cancelAnimationFrame(s),l("autoplayStop")},M=(e,s)=>{if(i.destroyed||!i.autoplay.running)return;clearTimeout(t),e||(f=!0);const a=()=>{l("autoplayPause"),i.params.autoplay.waitForTransition?i.wrapperEl.addEventListener("transitionend",y):C()};if(i.autoplay.paused=!0,s)return h&&(d=i.params.autoplay.delay),h=!1,void a();const r=d||i.params.autoplay.delay;d=r-((new Date).getTime()-b),i.isEnd&&d<0&&!i.params.loop||(d<0&&(d=0),a())},C=()=>{i.isEnd&&d<0&&!i.params.loop||i.destroyed||!i.autoplay.running||(b=(new Date).getTime(),f?(f=!1,x(d)):x(),i.autoplay.paused=!1,l("autoplayResume"))},P=()=>{if(i.destroyed||!i.autoplay.running)return;const e=a();"hidden"===e.visibilityState&&(f=!0,M(!0)),"visible"===e.visibilityState&&C()},L=e=>{"mouse"===e.pointerType&&(f=!0,g=!0,i.animating||i.autoplay.paused||M(!0))},I=e=>{"mouse"===e.pointerType&&(g=!1,i.autoplay.paused&&C())};n("init",(()=>{i.params.autoplay.enabled&&(i.params.autoplay.pauseOnMouseEnter&&(i.el.addEventListener("pointerenter",L),i.el.addEventListener("pointerleave",I)),a().addEventListener("visibilitychange",P),S())})),n("destroy",(()=>{i.el&&"string"!=typeof i.el&&(i.el.removeEventListener("pointerenter",L),i.el.removeEventListener("pointerleave",I)),a().removeEventListener("visibilitychange",P),i.autoplay.running&&T()})),n("_freeModeStaticRelease",(()=>{(u||f)&&C()})),n("_freeModeNoMomentumRelease",(()=>{i.params.autoplay.disableOnInteraction?T():M(!0,!0)})),n("beforeTransitionStart",((e,t,s)=>{!i.destroyed&&i.autoplay.running&&(s||!i.params.autoplay.disableOnInteraction?M(!0,!0):T())})),n("sliderFirstMove",(()=>{!i.destroyed&&i.autoplay.running&&(i.params.autoplay.disableOnInteraction?T():(p=!0,u=!1,f=!1,m=setTimeout((()=>{f=!0,u=!0,M(!0)}),200)))})),n("touchEnd",(()=>{if(!i.destroyed&&i.autoplay.running&&p){if(clearTimeout(m),clearTimeout(t),i.params.autoplay.disableOnInteraction)return u=!1,void(p=!1);u&&i.params.cssMode&&C(),u=!1,p=!1}})),n("slideChange",(()=>{!i.destroyed&&i.autoplay.running&&(h=!0)})),Object.assign(i.autoplay,{start:S,stop:T,pause:M,resume:C})},function(e){let{swiper:t,extendParams:s,on:i}=e;s({thumbs:{swiper:null,multipleActiveThumbs:!0,autoScrollOffset:0,slideThumbActiveClass:"swiper-slide-thumb-active",thumbsContainerClass:"swiper-thumbs"}});let r=!1,n=!1;function l(){const e=t.thumbs.swiper;if(!e||e.destroyed)return;const s=e.clickedIndex,a=e.clickedSlide;if(a&&a.classList.contains(t.params.thumbs.slideThumbActiveClass))return;if(null==s)return;let i;i=e.params.loop?parseInt(e.clickedSlide.getAttribute("data-swiper-slide-index"),10):s,t.params.loop?t.slideToLoop(i):t.slideTo(i)}function o(){const{thumbs:e}=t.params;if(r)return!1;r=!0;const s=t.constructor;if(e.swiper instanceof s)t.thumbs.swiper=e.swiper,Object.assign(t.thumbs.swiper.originalParams,{watchSlidesProgress:!0,slideToClickedSlide:!1}),Object.assign(t.thumbs.swiper.params,{watchSlidesProgress:!0,slideToClickedSlide:!1}),t.thumbs.swiper.update();else if(c(e.swiper)){const a=Object.assign({},e.swiper);Object.assign(a,{watchSlidesProgress:!0,slideToClickedSlide:!1}),t.thumbs.swiper=new s(a),n=!0}return t.thumbs.swiper.el.classList.add(t.params.thumbs.thumbsContainerClass),t.thumbs.swiper.on("tap",l),!0}function d(e){const s=t.thumbs.swiper;if(!s||s.destroyed)return;const a="auto"===s.params.slidesPerView?s.slidesPerViewDynamic():s.params.slidesPerView;let i=1;const r=t.params.thumbs.slideThumbActiveClass;if(t.params.slidesPerView>1&&!t.params.centeredSlides&&(i=t.params.slidesPerView),t.params.thumbs.multipleActiveThumbs||(i=1),i=Math.floor(i),s.slides.forEach((e=>e.classList.remove(r))),s.params.loop||s.params.virtual&&s.params.virtual.enabled)for(let e=0;e<i;e+=1)f(s.slidesEl,`[data-swiper-slide-index="${t.realIndex+e}"]`).forEach((e=>{e.classList.add(r)}));else for(let e=0;e<i;e+=1)s.slides[t.realIndex+e]&&s.slides[t.realIndex+e].classList.add(r);const n=t.params.thumbs.autoScrollOffset,l=n&&!s.params.loop;if(t.realIndex!==s.realIndex||l){const i=s.activeIndex;let r,o;if(s.params.loop){const e=s.slides.filter((e=>e.getAttribute("data-swiper-slide-index")===`${t.realIndex}`))[0];r=s.slides.indexOf(e),o=t.activeIndex>t.previousIndex?"next":"prev"}else r=t.realIndex,o=r>t.previousIndex?"next":"prev";l&&(r+="next"===o?n:-1*n),s.visibleSlidesIndexes&&s.visibleSlidesIndexes.indexOf(r)<0&&(s.params.centeredSlides?r=r>i?r-Math.floor(a/2)+1:r+Math.floor(a/2)-1:r>i&&s.params.slidesPerGroup,s.slideTo(r,e?0:void 0))}}t.thumbs={swiper:null},i("beforeInit",(()=>{const{thumbs:e}=t.params;if(e&&e.swiper)if("string"==typeof e.swiper||e.swiper instanceof HTMLElement){const s=a(),i=()=>{const a="string"==typeof e.swiper?s.querySelector(e.swiper):e.swiper;if(a&&a.swiper)e.swiper=a.swiper,o(),d(!0);else if(a){const s=`${t.params.eventsPrefix}init`,i=r=>{e.swiper=r.detail[0],a.removeEventListener(s,i),o(),d(!0),e.swiper.update(),t.update()};a.addEventListener(s,i)}return a},r=()=>{if(t.destroyed)return;i()||requestAnimationFrame(r)};requestAnimationFrame(r)}else o(),d(!0)})),i("slideChange update resize observerUpdate",(()=>{d()})),i("setTransition",((e,s)=>{const a=t.thumbs.swiper;a&&!a.destroyed&&a.setTransition(s)})),i("beforeDestroy",(()=>{const e=t.thumbs.swiper;e&&!e.destroyed&&n&&e.destroy()})),Object.assign(t.thumbs,{init:o,update:d})},function(e){let{swiper:t,extendParams:s,emit:a,once:i}=e;s({freeMode:{enabled:!1,momentum:!0,momentumRatio:1,momentumBounce:!0,momentumBounceRatio:1,momentumVelocityRatio:1,sticky:!1,minimumVelocity:.02}}),Object.assign(t,{freeMode:{onTouchStart:function(){if(t.params.cssMode)return;const e=t.getTranslate();t.setTranslate(e),t.setTransition(0),t.touchEventsData.velocities.length=0,t.freeMode.onTouchEnd({currentPos:t.rtl?t.translate:-t.translate})},onTouchMove:function(){if(t.params.cssMode)return;const{touchEventsData:e,touches:s}=t;0===e.velocities.length&&e.velocities.push({position:s[t.isHorizontal()?"startX":"startY"],time:e.touchStartTime}),e.velocities.push({position:s[t.isHorizontal()?"currentX":"currentY"],time:o()})},onTouchEnd:function(e){let{currentPos:s}=e;if(t.params.cssMode)return;const{params:r,wrapperEl:n,rtlTranslate:l,snapGrid:d,touchEventsData:c}=t,p=o()-c.touchStartTime;if(s<-t.minTranslate())t.slideTo(t.activeIndex);else if(s>-t.maxTranslate())t.slides.length<d.length?t.slideTo(d.length-1):t.slideTo(t.slides.length-1);else{if(r.freeMode.momentum){if(c.velocities.length>1){const e=c.velocities.pop(),s=c.velocities.pop(),a=e.position-s.position,i=e.time-s.time;t.velocity=a/i,t.velocity/=2,Math.abs(t.velocity)<r.freeMode.minimumVelocity&&(t.velocity=0),(i>150||o()-e.time>300)&&(t.velocity=0)}else t.velocity=0;t.velocity*=r.freeMode.momentumVelocityRatio,c.velocities.length=0;let e=1e3*r.freeMode.momentumRatio;const s=t.velocity*e;let p=t.translate+s;l&&(p=-p);let u,m=!1;const h=20*Math.abs(t.velocity)*r.freeMode.momentumBounceRatio;let f;if(p<t.maxTranslate())r.freeMode.momentumBounce?(p+t.maxTranslate()<-h&&(p=t.maxTranslate()-h),u=t.maxTranslate(),m=!0,c.allowMomentumBounce=!0):p=t.maxTranslate(),r.loop&&r.centeredSlides&&(f=!0);else if(p>t.minTranslate())r.freeMode.momentumBounce?(p-t.minTranslate()>h&&(p=t.minTranslate()+h),u=t.minTranslate(),m=!0,c.allowMomentumBounce=!0):p=t.minTranslate(),r.loop&&r.centeredSlides&&(f=!0);else if(r.freeMode.sticky){let e;for(let t=0;t<d.length;t+=1)if(d[t]>-p){e=t;break}p=Math.abs(d[e]-p)<Math.abs(d[e-1]-p)||"next"===t.swipeDirection?d[e]:d[e-1],p=-p}if(f&&i("transitionEnd",(()=>{t.loopFix()})),0!==t.velocity){if(e=l?Math.abs((-p-t.translate)/t.velocity):Math.abs((p-t.translate)/t.velocity),r.freeMode.sticky){const s=Math.abs((l?-p:p)-t.translate),a=t.slidesSizesGrid[t.activeIndex];e=s<a?r.speed:s<2*a?1.5*r.speed:2.5*r.speed}}else if(r.freeMode.sticky)return void t.slideToClosest();r.freeMode.momentumBounce&&m?(t.updateProgress(u),t.setTransition(e),t.setTranslate(p),t.transitionStart(!0,t.swipeDirection),t.animating=!0,x(n,(()=>{t&&!t.destroyed&&c.allowMomentumBounce&&(a("momentumBounce"),t.setTransition(r.speed),setTimeout((()=>{t.setTranslate(u),x(n,(()=>{t&&!t.destroyed&&t.transitionEnd()}))}),0))}))):t.velocity?(a("_freeModeNoMomentumRelease"),t.updateProgress(p),t.setTransition(e),t.setTranslate(p),t.transitionStart(!0,t.swipeDirection),t.animating||(t.animating=!0,x(n,(()=>{t&&!t.destroyed&&t.transitionEnd()})))):t.updateProgress(p),t.updateActiveIndex(),t.updateSlidesClasses()}else{if(r.freeMode.sticky)return void t.slideToClosest();r.freeMode&&a("_freeModeNoMomentumRelease")}(!r.freeMode.momentum||p>=r.longSwipesMs)&&(a("_freeModeStaticRelease"),t.updateProgress(),t.updateActiveIndex(),t.updateSlidesClasses())}}}})},function(e){let t,s,a,i,{swiper:r,extendParams:n,on:l}=e;n({grid:{rows:1,fill:"column"}});const o=()=>{let e=r.params.spaceBetween;return"string"==typeof e&&e.indexOf("%")>=0?e=parseFloat(e.replace("%",""))/100*r.size:"string"==typeof e&&(e=parseFloat(e)),e};l("init",(()=>{i=r.params.grid&&r.params.grid.rows>1})),l("update",(()=>{const{params:e,el:t}=r,s=e.grid&&e.grid.rows>1;i&&!s?(t.classList.remove(`${e.containerModifierClass}grid`,`${e.containerModifierClass}grid-column`),a=1,r.emitContainerClasses()):!i&&s&&(t.classList.add(`${e.containerModifierClass}grid`),"column"===e.grid.fill&&t.classList.add(`${e.containerModifierClass}grid-column`),r.emitContainerClasses()),i=s})),r.grid={initSlides:e=>{const{slidesPerView:i}=r.params,{rows:n,fill:l}=r.params.grid,o=r.virtual&&r.params.virtual.enabled?r.virtual.slides.length:e.length;a=Math.floor(o/n),t=Math.floor(o/n)===o/n?o:Math.ceil(o/n)*n,"auto"!==i&&"row"===l&&(t=Math.max(t,i*n)),s=t/n},unsetSlides:()=>{r.slides&&r.slides.forEach((e=>{e.swiperSlideGridSet&&(e.style.height="",e.style[r.getDirectionLabel("margin-top")]="")}))},updateSlide:(e,i,n)=>{const{slidesPerGroup:l}=r.params,d=o(),{rows:c,fill:p}=r.params.grid,u=r.virtual&&r.params.virtual.enabled?r.virtual.slides.length:n.length;let m,h,f;if("row"===p&&l>1){const s=Math.floor(e/(l*c)),a=e-c*l*s,r=0===s?l:Math.min(Math.ceil((u-s*c*l)/c),l);f=Math.floor(a/r),h=a-f*r+s*l,m=h+f*t/c,i.style.order=m}else"column"===p?(h=Math.floor(e/c),f=e-h*c,(h>a||h===a&&f===c-1)&&(f+=1,f>=c&&(f=0,h+=1))):(f=Math.floor(e/s),h=e-f*s);i.row=f,i.column=h,i.style.height=`calc((100% - ${(c-1)*d}px) / ${c})`,i.style[r.getDirectionLabel("margin-top")]=0!==f?d&&`${d}px`:"",i.swiperSlideGridSet=!0},updateWrapperSize:(e,s)=>{const{centeredSlides:a,roundLengths:i}=r.params,n=o(),{rows:l}=r.params.grid;if(r.virtualSize=(e+n)*t,r.virtualSize=Math.ceil(r.virtualSize/l)-n,r.params.cssMode||(r.wrapperEl.style[r.getDirectionLabel("width")]=`${r.virtualSize+n}px`),a){const e=[];for(let t=0;t<s.length;t+=1){let a=s[t];i&&(a=Math.floor(a)),s[t]<r.virtualSize+s[0]&&e.push(a)}s.splice(0,s.length),s.push(...e)}}}},function(e){let{swiper:t}=e;Object.assign(t,{appendSlide:le.bind(t),prependSlide:oe.bind(t),addSlide:de.bind(t),removeSlide:ce.bind(t),removeAllSlides:pe.bind(t)})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({fadeEffect:{crossFade:!1}}),ue({effect:"fade",swiper:t,on:a,setTranslate:()=>{const{slides:e}=t;t.params.fadeEffect;for(let s=0;s<e.length;s+=1){const e=t.slides[s];let a=-e.swiperSlideOffset;t.params.virtualTranslate||(a-=t.translate);let i=0;t.isHorizontal()||(i=a,a=0);const r=t.params.fadeEffect.crossFade?Math.max(1-Math.abs(e.progress),0):1+Math.min(Math.max(e.progress,-1),0),n=me(0,e);n.style.opacity=r,n.style.transform=`translate3d(${a}px, ${i}px, 0px)`}},setTransition:e=>{const s=t.slides.map((e=>h(e)));s.forEach((t=>{t.style.transitionDuration=`${e}ms`})),he({swiper:t,duration:e,transformElements:s,allSlides:!0})},overwriteParams:()=>({slidesPerView:1,slidesPerGroup:1,watchSlidesProgress:!0,spaceBetween:0,virtualTranslate:!t.params.cssMode})})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({cubeEffect:{slideShadows:!0,shadow:!0,shadowOffset:20,shadowScale:.94}});const i=(e,t,s)=>{let a=s?e.querySelector(".swiper-slide-shadow-left"):e.querySelector(".swiper-slide-shadow-top"),i=s?e.querySelector(".swiper-slide-shadow-right"):e.querySelector(".swiper-slide-shadow-bottom");a||(a=v("div",("swiper-slide-shadow-cube swiper-slide-shadow-"+(s?"left":"top")).split(" ")),e.append(a)),i||(i=v("div",("swiper-slide-shadow-cube swiper-slide-shadow-"+(s?"right":"bottom")).split(" ")),e.append(i)),a&&(a.style.opacity=Math.max(-t,0)),i&&(i.style.opacity=Math.max(t,0))};ue({effect:"cube",swiper:t,on:a,setTranslate:()=>{const{el:e,wrapperEl:s,slides:a,width:r,height:n,rtlTranslate:l,size:o,browser:d}=t,c=M(t),p=t.params.cubeEffect,u=t.isHorizontal(),m=t.virtual&&t.params.virtual.enabled;let h,f=0;p.shadow&&(u?(h=t.wrapperEl.querySelector(".swiper-cube-shadow"),h||(h=v("div","swiper-cube-shadow"),t.wrapperEl.append(h)),h.style.height=`${r}px`):(h=e.querySelector(".swiper-cube-shadow"),h||(h=v("div","swiper-cube-shadow"),e.append(h))));for(let e=0;e<a.length;e+=1){const t=a[e];let s=e;m&&(s=parseInt(t.getAttribute("data-swiper-slide-index"),10));let r=90*s,n=Math.floor(r/360);l&&(r=-r,n=Math.floor(-r/360));const d=Math.max(Math.min(t.progress,1),-1);let h=0,g=0,v=0;s%4==0?(h=4*-n*o,v=0):(s-1)%4==0?(h=0,v=4*-n*o):(s-2)%4==0?(h=o+4*n*o,v=o):(s-3)%4==0&&(h=-o,v=3*o+4*o*n),l&&(h=-h),u||(g=h,h=0);const w=`rotateX(${c(u?0:-r)}deg) rotateY(${c(u?r:0)}deg) translate3d(${h}px, ${g}px, ${v}px)`;d<=1&&d>-1&&(f=90*s+90*d,l&&(f=90*-s-90*d)),t.style.transform=w,p.slideShadows&&i(t,d,u)}if(s.style.transformOrigin=`50% 50% -${o/2}px`,s.style["-webkit-transform-origin"]=`50% 50% -${o/2}px`,p.shadow)if(u)h.style.transform=`translate3d(0px, ${r/2+p.shadowOffset}px, ${-r/2}px) rotateX(89.99deg) rotateZ(0deg) scale(${p.shadowScale})`;else{const e=Math.abs(f)-90*Math.floor(Math.abs(f)/90),t=1.5-(Math.sin(2*e*Math.PI/360)/2+Math.cos(2*e*Math.PI/360)/2),s=p.shadowScale,a=p.shadowScale/t,i=p.shadowOffset;h.style.transform=`scale3d(${s}, 1, ${a}) translate3d(0px, ${n/2+i}px, ${-n/2/a}px) rotateX(-89.99deg)`}const g=(d.isSafari||d.isWebView)&&d.needPerspectiveFix?-o/2:0;s.style.transform=`translate3d(0px,0,${g}px) rotateX(${c(t.isHorizontal()?0:f)}deg) rotateY(${c(t.isHorizontal()?-f:0)}deg)`,s.style.setProperty("--swiper-cube-translate-z",`${g}px`)},setTransition:e=>{const{el:s,slides:a}=t;if(a.forEach((t=>{t.style.transitionDuration=`${e}ms`,t.querySelectorAll(".swiper-slide-shadow-top, .swiper-slide-shadow-right, .swiper-slide-shadow-bottom, .swiper-slide-shadow-left").forEach((t=>{t.style.transitionDuration=`${e}ms`}))})),t.params.cubeEffect.shadow&&!t.isHorizontal()){const t=s.querySelector(".swiper-cube-shadow");t&&(t.style.transitionDuration=`${e}ms`)}},recreateShadows:()=>{const e=t.isHorizontal();t.slides.forEach((t=>{const s=Math.max(Math.min(t.progress,1),-1);i(t,s,e)}))},getEffectParams:()=>t.params.cubeEffect,perspective:()=>!0,overwriteParams:()=>({slidesPerView:1,slidesPerGroup:1,watchSlidesProgress:!0,resistanceRatio:0,spaceBetween:0,centeredSlides:!1,virtualTranslate:!0})})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({flipEffect:{slideShadows:!0,limitRotation:!0}});const i=(e,s)=>{let a=t.isHorizontal()?e.querySelector(".swiper-slide-shadow-left"):e.querySelector(".swiper-slide-shadow-top"),i=t.isHorizontal()?e.querySelector(".swiper-slide-shadow-right"):e.querySelector(".swiper-slide-shadow-bottom");a||(a=fe("flip",e,t.isHorizontal()?"left":"top")),i||(i=fe("flip",e,t.isHorizontal()?"right":"bottom")),a&&(a.style.opacity=Math.max(-s,0)),i&&(i.style.opacity=Math.max(s,0))};ue({effect:"flip",swiper:t,on:a,setTranslate:()=>{const{slides:e,rtlTranslate:s}=t,a=t.params.flipEffect,r=M(t);for(let n=0;n<e.length;n+=1){const l=e[n];let o=l.progress;t.params.flipEffect.limitRotation&&(o=Math.max(Math.min(l.progress,1),-1));const d=l.swiperSlideOffset;let c=-180*o,p=0,u=t.params.cssMode?-d-t.translate:-d,m=0;t.isHorizontal()?s&&(c=-c):(m=u,u=0,p=-c,c=0),l.style.zIndex=-Math.abs(Math.round(o))+e.length,a.slideShadows&&i(l,o);const h=`translate3d(${u}px, ${m}px, 0px) rotateX(${r(p)}deg) rotateY(${r(c)}deg)`;me(0,l).style.transform=h}},setTransition:e=>{const s=t.slides.map((e=>h(e)));s.forEach((t=>{t.style.transitionDuration=`${e}ms`,t.querySelectorAll(".swiper-slide-shadow-top, .swiper-slide-shadow-right, .swiper-slide-shadow-bottom, .swiper-slide-shadow-left").forEach((t=>{t.style.transitionDuration=`${e}ms`}))})),he({swiper:t,duration:e,transformElements:s})},recreateShadows:()=>{t.params.flipEffect,t.slides.forEach((e=>{let s=e.progress;t.params.flipEffect.limitRotation&&(s=Math.max(Math.min(e.progress,1),-1)),i(e,s)}))},getEffectParams:()=>t.params.flipEffect,perspective:()=>!0,overwriteParams:()=>({slidesPerView:1,slidesPerGroup:1,watchSlidesProgress:!0,spaceBetween:0,virtualTranslate:!t.params.cssMode})})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({coverflowEffect:{rotate:50,stretch:0,depth:100,scale:1,modifier:1,slideShadows:!0}}),ue({effect:"coverflow",swiper:t,on:a,setTranslate:()=>{const{width:e,height:s,slides:a,slidesSizesGrid:i}=t,r=t.params.coverflowEffect,n=t.isHorizontal(),l=t.translate,o=n?e/2-l:s/2-l,d=n?r.rotate:-r.rotate,c=r.depth,p=M(t);for(let e=0,t=a.length;e<t;e+=1){const t=a[e],s=i[e],l=(o-t.swiperSlideOffset-s/2)/s,u="function"==typeof r.modifier?r.modifier(l):l*r.modifier;let m=n?d*u:0,h=n?0:d*u,f=-c*Math.abs(u),g=r.stretch;"string"==typeof g&&-1!==g.indexOf("%")&&(g=parseFloat(r.stretch)/100*s);let v=n?0:g*u,w=n?g*u:0,b=1-(1-r.scale)*Math.abs(u);Math.abs(w)<.001&&(w=0),Math.abs(v)<.001&&(v=0),Math.abs(f)<.001&&(f=0),Math.abs(m)<.001&&(m=0),Math.abs(h)<.001&&(h=0),Math.abs(b)<.001&&(b=0);const y=`translate3d(${w}px,${v}px,${f}px)  rotateX(${p(h)}deg) rotateY(${p(m)}deg) scale(${b})`;if(me(0,t).style.transform=y,t.style.zIndex=1-Math.abs(Math.round(u)),r.slideShadows){let e=n?t.querySelector(".swiper-slide-shadow-left"):t.querySelector(".swiper-slide-shadow-top"),s=n?t.querySelector(".swiper-slide-shadow-right"):t.querySelector(".swiper-slide-shadow-bottom");e||(e=fe("coverflow",t,n?"left":"top")),s||(s=fe("coverflow",t,n?"right":"bottom")),e&&(e.style.opacity=u>0?u:0),s&&(s.style.opacity=-u>0?-u:0)}}},setTransition:e=>{t.slides.map((e=>h(e))).forEach((t=>{t.style.transitionDuration=`${e}ms`,t.querySelectorAll(".swiper-slide-shadow-top, .swiper-slide-shadow-right, .swiper-slide-shadow-bottom, .swiper-slide-shadow-left").forEach((t=>{t.style.transitionDuration=`${e}ms`}))}))},perspective:()=>!0,overwriteParams:()=>({watchSlidesProgress:!0})})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({creativeEffect:{limitProgress:1,shadowPerProgress:!1,progressMultiplier:1,perspective:!0,prev:{translate:[0,0,0],rotate:[0,0,0],opacity:1,scale:1},next:{translate:[0,0,0],rotate:[0,0,0],opacity:1,scale:1}}});const i=e=>"string"==typeof e?e:`${e}px`;ue({effect:"creative",swiper:t,on:a,setTranslate:()=>{const{slides:e,wrapperEl:s,slidesSizesGrid:a}=t,r=t.params.creativeEffect,{progressMultiplier:n}=r,l=t.params.centeredSlides,o=M(t);if(l){const e=a[0]/2-t.params.slidesOffsetBefore||0;s.style.transform=`translateX(calc(50% - ${e}px))`}for(let s=0;s<e.length;s+=1){const a=e[s],d=a.progress,c=Math.min(Math.max(a.progress,-r.limitProgress),r.limitProgress);let p=c;l||(p=Math.min(Math.max(a.originalProgress,-r.limitProgress),r.limitProgress));const u=a.swiperSlideOffset,m=[t.params.cssMode?-u-t.translate:-u,0,0],h=[0,0,0];let f=!1;t.isHorizontal()||(m[1]=m[0],m[0]=0);let g={translate:[0,0,0],rotate:[0,0,0],scale:1,opacity:1};c<0?(g=r.next,f=!0):c>0&&(g=r.prev,f=!0),m.forEach(((e,t)=>{m[t]=`calc(${e}px + (${i(g.translate[t])} * ${Math.abs(c*n)}))`})),h.forEach(((e,t)=>{let s=g.rotate[t]*Math.abs(c*n);h[t]=s})),a.style.zIndex=-Math.abs(Math.round(d))+e.length;const v=m.join(", "),w=`rotateX(${o(h[0])}deg) rotateY(${o(h[1])}deg) rotateZ(${o(h[2])}deg)`,b=p<0?`scale(${1+(1-g.scale)*p*n})`:`scale(${1-(1-g.scale)*p*n})`,y=p<0?1+(1-g.opacity)*p*n:1-(1-g.opacity)*p*n,E=`translate3d(${v}) ${w} ${b}`;if(f&&g.shadow||!f){let e=a.querySelector(".swiper-slide-shadow");if(!e&&g.shadow&&(e=fe("creative",a)),e){const t=r.shadowPerProgress?c*(1/r.limitProgress):c;e.style.opacity=Math.min(Math.max(Math.abs(t),0),1)}}const x=me(0,a);x.style.transform=E,x.style.opacity=y,g.origin&&(x.style.transformOrigin=g.origin)}},setTransition:e=>{const s=t.slides.map((e=>h(e)));s.forEach((t=>{t.style.transitionDuration=`${e}ms`,t.querySelectorAll(".swiper-slide-shadow").forEach((t=>{t.style.transitionDuration=`${e}ms`}))})),he({swiper:t,duration:e,transformElements:s,allSlides:!0})},perspective:()=>t.params.creativeEffect.perspective,overwriteParams:()=>({watchSlidesProgress:!0,virtualTranslate:!t.params.cssMode})})},function(e){let{swiper:t,extendParams:s,on:a}=e;s({cardsEffect:{slideShadows:!0,rotate:!0,perSlideRotate:2,perSlideOffset:8}}),ue({effect:"cards",swiper:t,on:a,setTranslate:()=>{const{slides:e,activeIndex:s,rtlTranslate:a}=t,i=t.params.cardsEffect,{startTranslate:r,isTouched:n}=t.touchEventsData,l=a?-t.translate:t.translate;for(let o=0;o<e.length;o+=1){const d=e[o],c=d.progress,p=Math.min(Math.max(c,-4),4);let u=d.swiperSlideOffset;t.params.centeredSlides&&!t.params.cssMode&&(t.wrapperEl.style.transform=`translateX(${t.minTranslate()}px)`),t.params.centeredSlides&&t.params.cssMode&&(u-=e[0].swiperSlideOffset);let m=t.params.cssMode?-u-t.translate:-u,h=0;const f=-100*Math.abs(p);let g=1,v=-i.perSlideRotate*p,w=i.perSlideOffset-.75*Math.abs(p);const b=t.virtual&&t.params.virtual.enabled?t.virtual.from+o:o,y=(b===s||b===s-1)&&p>0&&p<1&&(n||t.params.cssMode)&&l<r,E=(b===s||b===s+1)&&p<0&&p>-1&&(n||t.params.cssMode)&&l>r;if(y||E){const e=(1-Math.abs((Math.abs(p)-.5)/.5))**.5;v+=-28*p*e,g+=-.5*e,w+=96*e,h=-25*e*Math.abs(p)+"%"}if(m=p<0?`calc(${m}px ${a?"-":"+"} (${w*Math.abs(p)}%))`:p>0?`calc(${m}px ${a?"-":"+"} (-${w*Math.abs(p)}%))`:`${m}px`,!t.isHorizontal()){const e=h;h=m,m=e}const x=p<0?""+(1+(1-g)*p):""+(1-(1-g)*p),S=`\n        translate3d(${m}, ${h}, ${f}px)\n        rotateZ(${i.rotate?a?-v:v:0}deg)\n        scale(${x})\n      `;if(i.slideShadows){let e=d.querySelector(".swiper-slide-shadow");e||(e=fe("cards",d)),e&&(e.style.opacity=Math.min(Math.max((Math.abs(p)-.5)/.5,0),1))}d.style.zIndex=-Math.abs(Math.round(c))+e.length;me(0,d).style.transform=S}},setTransition:e=>{const s=t.slides.map((e=>h(e)));s.forEach((t=>{t.style.transitionDuration=`${e}ms`,t.querySelectorAll(".swiper-slide-shadow").forEach((t=>{t.style.transitionDuration=`${e}ms`}))})),he({swiper:t,duration:e,transformElements:s})},perspective:()=>!0,overwriteParams:()=>({watchSlidesProgress:!0,virtualTranslate:!t.params.cssMode})})}];return ie.use(ge),ie}();
// 运行
HomeSwiper.start();
