import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, PayloadTooLargeException, Post, Put, Query,
  Req, UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PlaybackService } from '../playback/playback.service';
import { ReplayEmitter } from '../playback/replay-emitter';
import { CreateSessionDto } from './dto/create-session.dto';
import { RenameSessionDto } from './dto/rename-session.dto';
import { ReplayIndicatorsService } from './indicators.service';
import { ReplayDrawingsService } from './drawings.service';
import { ReplaySessionService } from './session.service';
import { ReplayTradesService } from './trades.service';

// 20 indicators of the widest type are ~7 KB
const MAX_INDICATORS_BODY = 32_768;

interface AuthenticatedRequest extends Request {
  user: { id: string; email: string; role: string };
}

@Controller('replay/sessions')
@UseGuards(JwtAuthGuard)
export class ReplaySessionController {
  constructor(
    private readonly sessions: ReplaySessionService,
    private readonly playback: PlaybackService,
    private readonly emitter: ReplayEmitter,
    private readonly trades: ReplayTradesService,
    private readonly indicators: ReplayIndicatorsService,
    private readonly drawings: ReplayDrawingsService,
  ) {}

  // POST /api/replay/sessions — 201 PAUSED, the user's current session; a playing session
  // pauses first
  @Post()
  create(@Req() req: AuthenticatedRequest, @Body() dto: CreateSessionDto) {
    return this.playback.createAndOpen(req.user.id, () => this.sessions.create(req.user.id, dto));
  }

  // GET /api/replay/sessions[?cursor=] — "My replays": every session of the user, last opened
  // first, 20 a page
  @Get()
  list(@Req() req: AuthenticatedRequest, @Query('cursor') cursor?: string) {
    return this.sessions.list(req.user.id, cursor);
  }

  // PATCH /api/replay/sessions/:id { title } — rename (any status); '' or null: the auto name
  @Patch(':id')
  rename(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RenameSessionDto) {
    return this.sessions.rename(req.user.id, id, dto.title);
  }

  // DELETE /api/replay/sessions/:id — an ENDED session and its positions, for good (204);
  // 409 while it isn't ENDED
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.sessions.remove(req.user.id, id);
  }

  // GET /api/replay/sessions/active — the current session (latest opened, not ENDED); 404 when there is none
  @Get('active')
  getActive(@Req() req: AuthenticatedRequest) {
    return this.sessions.getActive(req.user.id);
  }

  // POST /api/replay/sessions/:id/open — the session's full state; a playing session pauses
  // first. An unended one becomes the current one (PAUSED); an ENDED one is read-only.
  @Post(':id/open')
  @HttpCode(HttpStatus.OK)
  open(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.playback.open(req.user.id, id);
  }

  // POST /api/replay/sessions/:id/end — closes open positions at the clock price
  // (its timer stops and the user's sockets get 'ended')
  @Post(':id/end')
  @HttpCode(HttpStatus.OK)
  async end(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const ended = await this.sessions.end(req.user.id, id);
    this.playback.forget(ended.session.id);
    this.emitter.toUser(req.user.id, 'ended', ended, new Date(ended.session.clockTime));
    return ended;
  }

  // GET /api/replay/sessions/:id/trades[?cursor=] — closed trades, newest first, 20 a page;
  // 404 for a session that isn't the user's
  @Get(':id/trades')
  closedTrades(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Query('cursor') cursor?: string) {
    return this.trades.closedTrades(req.user.id, id, cursor);
  }

  // GET /api/replay/sessions/:id/stats — from every closed trade of the session
  @Get(':id/stats')
  stats(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.trades.stats(req.user.id, id);
  }

  // GET /api/replay/sessions/:id/indicators — { version, indicators } ({ 0, [] } when none
  // were saved); any status, 404 for a session that isn't the user's
  @Get(':id/indicators')
  getIndicators(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.indicators.get(req.user.id, id);
  }

  // PUT /api/replay/sessions/:id/indicators { version, indicators } — replaces the list;
  // 400 by @forexedge/common/replay-indicators' rules, 409 when version is stale. The body
  // is checked by that validator, not a DTO class (the global pipe skips an unknown type).
  @Put(':id/indicators')
  saveIndicators(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    if (JSON.stringify(body ?? null).length > MAX_INDICATORS_BODY) {
      throw new PayloadTooLargeException(`At most ${MAX_INDICATORS_BODY} bytes of indicator settings`);
    }
    return this.indicators.save(req.user.id, id, body);
  }

  // GET /api/replay/sessions/:id/drawings — { version, drawings } ({ 0, [] } when none were
  // saved); any status, 404 for a session that isn't the user's
  @Get(':id/drawings')
  getDrawings(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.drawings.get(req.user.id, id);
  }

  // PUT /api/replay/sessions/:id/drawings { version, drawings } — replaces the list; 400 by
  // @forexedge/common/replay-drawings' rules, 409 when version is stale. The body (at most
  // 256 KB) is read by drawingsBodyReader, then checked by that validator, not a DTO class.
  @Put(':id/drawings')
  saveDrawings(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.drawings.save(req.user.id, id, body);
  }

  // GET /api/replay/sessions/:id/contract — the pair's contract spec and the commission, for
  // the chart's position tool; read-only, any status, 404 for a session that isn't the user's
  @Get(':id/contract')
  getContract(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.drawings.contract(req.user.id, id);
  }
}
