module tb_top;
  import uvm_pkg::*;
  import my_pkg::*;
  logic clk = 1'b0;
  always #5 clk = ~clk;
  my_if u_if (.clk(clk));
  initial run_test("my_test");
endmodule
