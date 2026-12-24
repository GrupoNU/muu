package org.muu.mailtest

import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/** A server on this phone that only wants to know whether anybody asked it for anything. */
class Canary {
  class Answer(val status: String, val headers: List<String> = emptyList(), val body: ByteArray = ByteArray(0))

  private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
  val url = "http://127.0.0.1:${socket.localPort}"
  val asked = CopyOnWriteArrayList<String>()
  @Volatile var answer: (String) -> Answer = { Answer("204 No Content") }

  init {
    thread(isDaemon = true) { while (true) socket.accept().let { thread(isDaemon = true) { serve(it) } } }
  }

  private fun serve(client: Socket) = client.use { answer(it) }

  private fun answer(client: Socket) {
    val line = client.getInputStream().bufferedReader().readLine() ?: return
    val path = line.split(" ").getOrElse(1) { "" }
    asked += path
    val said = this.answer.invoke(path)
    client.getOutputStream().apply {
      write(("HTTP/1.1 ${said.status}\r\nConnection: close\r\nContent-Length: ${said.body.size}\r\n" +
        said.headers.joinToString("") { header -> "$header\r\n" } + "\r\n").toByteArray())
      write(said.body)
      flush()
    }
  }
}
